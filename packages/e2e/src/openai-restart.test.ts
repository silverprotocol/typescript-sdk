/**
 * A call that had its yes when the server stopped, with the real Agents SDK: the shared table of cases for
 * a function tool, and for the other kinds of call what the SDK's saved run shows and that none of them
 * runs a second time.
 */
import { Agent, applyPatchTool, computerTool, hostedMcpTool, run, RunState, setTracingDisabled, shellTool, tool, Usage } from "@openai/agents";
import { type AgEvent, type AgPendingAsk, HOST_COMPLETE, type JsonValue, NOT_RUN, Reducer, RESULT_UNKNOWN } from "@silverprotocol/core";
import { clientTool, createOpenaiNormalizer, editable, type OpenaiFunctionTool } from "@silverprotocol/openai-agents";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { askOf, shortIds } from "./openai-ask-ids.js";
import { problemsAfterANo, problemsAfterTheResult, problemsOf, problemsWhenAskedAgain, problemsWithNewQuestion, RESTART_CASES, RESTART_CASES_WITH_NEW_QUESTION, type RestartScene, type RestartSceneAfterTheResult, type RestartSceneAskedAgain, SAVED } from "./restart-cases.js";

setTracingDisabled(true);

type Item = { [k: string]: unknown };
type Tools = Agent["tools"];
const input = shortIds();
const says = (text: string): Item[] => [{ type: "message", id: `m_${text}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }];
const callOf = (id: string, name = id): Item => ({ type: "function_call", id: `fc_${id}`, callId: id, name, arguments: "{}", status: "completed" });

/** An agent whose model asks for the calls, and then answers. `read`: what the model was given, per reply. */
function app(first: Item[], tools: (ran: string[]) => Tools) {
  const ran: string[] = [], read: unknown[] = [], replies = [first, says("done"), says("done")];
  const model = {
    // An agent that is used as a tool runs without a stream.
    getResponse: (request: { input: unknown }) => (read.push(request.input), Promise.resolve({ output: replies.shift() ?? [], usage: new Usage() })),
    async *getStreamedResponse(request: { input: unknown }) {
      read.push(request.input);
      yield { type: "response_started" };
      yield { type: "response_done", response: { id: `r${read.length}`, output: replies.shift() ?? [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } };
    },
  };
  return { agent: new Agent({ name: "A", model: model as never, tools: tools(ran) }), ran, read };
}

/** The run pauses, every question gets its yes, and that is saved. Then the server is gone, and the text is loaded again. */
async function stopped(first: Item[], tools: (ran: string[]) => Tools, answer?: (open: readonly AgPendingAsk[]) => Parameters<typeof input.answers>[1]) {
  const one = app(first, tools);
  const stream = await run(one.agent, "x", { stream: true });
  for await (const _ of stream);
  await stream.completed;
  const open = input.openAsks(stream.state);
  const { native } = input.answers(stream.state, answer?.(open) ?? [{ forInputId: "in1", answers: open.map(({ ask }) => ({ askId: ask.askId, status: "resolved" })) }], { inputIds: ["in1"], started: [] });
  return { ...one, state: await RunState.fromString(one.agent, native.toString()) };
}

/** Called again, it goes on from the state that the run before has left. */
/** The shared cases know no inputs: here every answer is for the input whose run paused. */
const named = (given: Parameters<typeof input.answers>[1], host: Parameters<typeof input.answers>[2]): [Parameters<typeof input.answers>[1], Parameters<typeof input.answers>[2]] => [given.map((one) => ({ forInputId: "in1", ...one })), { inputIds: ["in1"], ...host }];

async function resume(paused: Awaited<ReturnType<typeof stopped>>, ...[given, host]: [Parameters<typeof input.answers>[1], Parameters<typeof input.answers>[2]]) {
  const { agent, state, ran, read } = paused;
  const before = ran.length;
  const { native, report } = input.answers(state, given, host);
  const n = createOpenaiNormalizer({ invokeId: "i2", hostCompletion: true });
  const events: AgEvent[] = report.flatMap((one) => n.push(one));
  const stream = await run(agent, native as typeof state, { stream: true });
  for await (const event of stream) events.push(...n.push(event as never));
  await stream.completed;
  events.push(...n.push({ type: HOST_COMPLETE } as JsonValue), ...n.flush());
  paused.state = stream.state;
  const done = events.flatMap((e) => (e.type === "tool.done" ? [Object(e) as { outcome?: string }] : []));
  return { runs: ran.length - before, modelSaw: JSON.stringify(read.slice(1)), closedAs: done[0]?.outcome, done };
}

/** `askAgain()`, what a client gets of it, and the saved text loaded again. */
async function asked({ agent, state }: { agent: Agent; state: Awaited<ReturnType<typeof stopped>>["state"] }, keys: readonly string[]) {
  const { native, report } = input.askAgain(state, keys);
  const n = createOpenaiNormalizer({ hostCompletion: true });
  const reducer = new Reducer();
  for (const event of [...report.flatMap((one) => n.push(one)), ...n.flush()]) reducer.push(event);
  expect(reducer.needsResync).toBe(false);
  const { turns } = reducer.result();
  const [outcome] = turns.map((turn) => turn.outcome);
  expect(turns).toHaveLength(1);
  if (outcome?.type !== "paused") throw new Error("the turn doesn't wait");
  return { asks: outcome.asks, turnId: turns[0]!.turnId, state: await RunState.fromString(agent, native.toString()) };
}

const plain = (ran: string[], name = "a"): OpenaiFunctionTool => tool({ name, description: "d", parameters: z.object({}), needsApproval: true, execute: () => (ran.push(name), Promise.resolve("R")) }) as OpenaiFunctionTool;

describe("a function call that had its yes when the server stopped", () => {
  it.each(RESTART_CASES)("$title", async (one) => {
    const paused = await stopped([callOf("a")], (ran) => [plain(ran)] as Tools);
    const scene: RestartScene = { open: input.openAsks(paused.state), saved: SAVED, check: (given, host) => input.check(paused.state, ...named(given, host)), resume: (given, host) => resume(paused, ...named(given, host)) };
    expect(await problemsOf(one, scene)).toEqual([]);
    if ("refused" in one.want) expect(paused.ran).toEqual([]);
  });

  it("what a client reads: a saved result as a result, an unknown one as an error", async () => {
    const word = async (host: (key: string) => Parameters<typeof input.answers>[2]) => (await resume(await stopped([callOf("a")], (ran) => [plain(ran)] as Tools), [], host("a"))).done;
    expect(await word((key) => ({ inputIds: ["in1"], started: [], finished: [{ key, outcome: { sent: 1 } }] }))).toMatchObject([{ outcome: "ok", content: [{ type: "text", text: '{"sent":1}' }] }]);
    expect(await word((key) => ({ inputIds: ["in1"], started: [key] }))).toMatchObject([{ outcome: "error", content: [{ type: "text", text: RESULT_UNKNOWN }] }]);
  });
});

describe("the app knows that the call had not started", () => {
  it("the person is asked again, and the old yes is not used", async () => {
    const build = async (): Promise<RestartSceneAskedAgain> => {
      const paused = await stopped([callOf("a")], (ran) => [plain(ran)] as Tools);
      return {
        open: input.openAsks(paused.state),
        saved: SAVED,
        check: (given, host) => input.check(paused.state, ...named(given, host)),
        resume: (given, host) => resume(paused, ...named(given, host)),
        openNow: () => input.openAsks(paused.state),
        state: () => paused.state.toString(),
        askAgain: async (keys) => {
          const [runs, calls] = [paused.ran.length, paused.read.length];
          const { asks, turnId, state } = await asked(paused, keys);
          paused.state = state;
          return { asks, turnId, runs: paused.ran.length - runs, modelCalls: paused.read.length - calls };
        },
        stopsAgainAfter: async (given) => {
          const { native } = input.answers(paused.state, ...named(given, { started: [] }));
          const text = native.toString();
          // The run goes on until the tool has run. Of it, nothing is saved.
          for await (const _ of await run(paused.agent, native, { stream: true })) if (paused.ran.length > 0) break;
          expect(paused.ran).toHaveLength(1);
          paused.state = await RunState.fromString(paused.agent, text);
        },
      };
    };
    expect(await problemsWhenAskedAgain(build)).toEqual([]);
  });

  it("a no stays a no, also when the server stopped before the run went on", async () => {
    const no = [{ forInputId: "in1", answers: [{ askId: "approval_a", status: "declined" as const }] }];
    const build = async () => {
      const paused = await stopped([callOf("a")], (ran) => [plain(ran)] as Tools, () => no);
      const scene: RestartScene = { open: input.openAsks(paused.state), saved: SAVED, check: (given, host) => input.check(paused.state, ...named(given, host)), resume: (given, host) => resume(paused, ...named(given, host)) };
      return { scene, askId: "approval_a" };
    };
    expect(await problemsAfterANo(build)).toEqual([]);
  });

  it("after that stop a client reads what it was: a no with a reason, one without, a saved result, or not known", async () => {
    const later = async (given: Parameters<typeof input.answers>[1], host?: Parameters<typeof input.answers>[2]) => {
      const paused = await stopped([callOf("a")], (ran) => [plain(ran)] as Tools, host === undefined ? () => given : undefined);
      if (host !== undefined) paused.state = await RunState.fromString(paused.agent, input.answers(paused.state, given, host).native.toString());
      return (await resume(paused, [], { inputIds: ["in1"], started: [] })).done;
    };
    const no = (more: object) => [{ forInputId: "in1", answers: [{ askId: "approval_a", status: "declined" as const, ...more }] }];
    expect(await later(no({ reason: "Too early." }))).toMatchObject([{ outcome: "denied", content: [{ type: "text", text: expect.stringContaining("Too early.") }] }]);
    expect(await later(no({}))).toMatchObject([{ outcome: "denied" }]);
    for (const outcome of ["sent", "sent "]) expect(await later([], { inputIds: ["in1"], started: [], finished: [{ key: "a", outcome }] })).toMatchObject([{ outcome: "ok", content: [{ type: "text", text: expect.stringContaining("sent") }] }]);
    // Another tool can have said the very words that the server or the SDK uses.
    const PLAIN_NO = "Tool execution was not approved.";
    const NOT_KNOWN = `${RESULT_UNKNOWN} It was not run again. Check before you call the tool again.`;
    const MARK = `The server wrote this. Nobody has refused the call: it did not run, and the person is being asked again. again-${"0".repeat(32)}`;
    for (const outcome of [PLAIN_NO, NOT_KNOWN, MARK]) {
      expect(await later([], { inputIds: ["in1"], started: [], finished: [{ key: "a", outcome }] })).toMatchObject([{ outcome: "ok", content: [{ type: "text", text: expect.stringContaining(outcome) }] }]);
      expect(await later(no({ reason: outcome }))).toMatchObject([{ outcome: "denied" }]);
    }
    expect(await later([], { inputIds: ["in1"], started: ["a"] })).toMatchObject([{ outcome: "error", content: [{ type: "text", text: RESULT_UNKNOWN }] }]);
  });

  it("the text after `answers()` can be the one before it: the README tells a store to compare a number", async () => {
    const paused = await stopped([callOf("a")], (ran) => [plain(ran)] as Tools, () => [{ forInputId: "in1", answers: [{ askId: "approval_a", status: "declined" }] }]);
    const before = paused.state.toString();
    expect(input.answers(paused.state, [], { inputIds: ["in1"], started: [] }).native.toString()).toBe(before);
  });

  it("of two calls only the one that had not started is a question again", async () => {
    const paused = await stopped([callOf("a"), callOf("b")], (ran) => [plain(ran), plain(ran, "b")] as Tools);
    paused.state = (await asked(paused, ["a"])).state;
    const [one, two] = input.openAsks(paused.state);
    expect([one?.mayHaveRun, two?.mayHaveRun, two?.key]).toEqual([undefined, true, "b"]);
    const yes = [{ forInputId: "in1", answers: [{ askId: one!.ask.askId, status: "resolved" as const }] }];
    expect(() => input.answers(paused.state, yes, { inputIds: ["in1"], started: [] })).toThrow("incomplete");
    const { done } = await resume(paused, yes, { inputIds: ["in1"], started: ["b"] });
    expect(paused.ran).toEqual(["a"]);
    expect(done.map(({ outcome }) => outcome).sort()).toEqual(["error", "ok"]);
  });

  it("a second stop after the new yes: the call may have run, and can be asked about once more", async () => {
    const paused = await stopped([callOf("a")], (ran) => [plain(ran)] as Tools);
    const seen = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const { asks, state } = await asked(paused, input.openAsks(paused.state).map(({ key }) => key));
      seen.add(asks[0]!.askId);
      input.answers(state, [{ forInputId: "in1", answers: [{ askId: asks[0]!.askId, status: "resolved" }] }], { inputIds: ["in1"], started: [] });
      paused.state = await RunState.fromString(paused.agent, state.toString());
      expect(input.openAsks(paused.state)).toMatchObject([{ key: "a", mayHaveRun: true }]);
    }
    expect(seen.size).toBe(3);
    expect(paused.ran).toEqual([]);
  });

  it("a person's reason that looks like the mark is a reason: the call is no question again", async () => {
    const first = await stopped([callOf("a")], (ran) => [plain(ran)] as Tools);
    const { state } = await asked(first, ["a"]);
    const mark = /The server wrote this[^"]*again-[0-9a-f]{32}/.exec(state.toString())?.[0] ?? "";
    expect(mark).not.toBe("");
    const paused = await stopped([callOf("a")], (ran) => [plain(ran)] as Tools, () => [{ forInputId: "in1", answers: [{ askId: "approval_a", status: "declined", reason: mark }] }]);
    expect(input.openAsks(paused.state)).toEqual([]);
    expect(await resume(paused, [], { inputIds: ["in1"], started: [] })).toMatchObject({ runs: 0, closedAs: "denied" });
  });

  it("an app that resumes past the converter: nothing runs, and no client reads that somebody refused", async () => {
    for (const [, first, tools] of KINDS) {
      const paused = await stopped(first, tools);
      const { state } = await asked(paused, input.openAsks(paused.state).map(({ key }) => key));
      const n = createOpenaiNormalizer({ invokeId: "i3", hostCompletion: true });
      const events: AgEvent[] = [];
      for await (const event of await run(paused.agent, state, { stream: true })) events.push(...n.push(event as never));
      const done = events.filter((e) => e.type === "tool.done");
      expect(done).toHaveLength(first.length);
      for (const one of done) expect(one).toMatchObject({ outcome: "error", content: [{ type: "text", text: NOT_RUN }] });
      expect(JSON.stringify(events)).not.toContain("again-");
      expect(paused.ran).toEqual([]);
    }
  });
});

describe("beside it, a question of the same pause that nobody has answered", () => {
  it.each(RESTART_CASES_WITH_NEW_QUESTION)("$title", async (one) => {
    const { agent, ran, read } = app([callOf("a"), callOf("b")], (list) => [plain(list), plain(list, "b")] as Tools);
    const stream = await run(agent, "x", { stream: true });
    for await (const _ of stream);
    await stream.completed;
    // One of the two got its yes, and the app saved that before it went on.
    stream.state.approve(stream.state.getInterruptions()[0]!);
    const paused = { agent, ran, read, state: await RunState.fromString(agent, stream.state.toString()) };
    const scene = {
      open: input.openAsks(paused.state),
      saved: SAVED,
      check: (given: Parameters<typeof input.answers>[1], host: Parameters<typeof input.answers>[2]) => input.check(paused.state, ...named(given, host)),
      resume: async (given: Parameters<typeof input.answers>[1], host: Parameters<typeof input.answers>[2]) => {
        const before = ran.length;
        const { modelSaw, done } = await resume(paused, ...named(given, host));
        const now = ran.slice(before);
        return { runs: now.filter((name) => name === "a").length, newRuns: now.filter((name) => name === "b").length, modelSaw, closedAs: done.find((e) => (e as { toolCallId?: string }).toolCallId === "a")?.outcome };
      },
    };
    expect(await problemsWithNewQuestion(one, scene)).toEqual([]);
  });
});

it("a person who writes on while a question is open: a run of its own, whose saved state holds only its own question", async () => {
  const { agent } = app([callOf("a")], (list) => [plain(list)] as Tools);
  const pause = async (from: Parameters<typeof run>[1]) => {
    const stream = await run(agent, from as string, { stream: true });
    for await (const _ of stream);
    await stream.completed;
    return stream;
  };
  const first = await pause("x");
  const other = app([callOf("c", "a")], (list) => [plain(list)] as Tools);
  const second = await run(other.agent, [...first.history, { role: "user", content: "wait" }], { stream: true });
  for await (const _ of second);
  await second.completed;
  expect([first, second].map(({ state }) => input.openAsks(state).map(({ key }) => key))).toEqual([["a"], ["c"]]);
});

describe("the server stops when our stream has just shown the tool's result", () => {
  /** What an app can have saved by then. The SDK saves nothing itself. */
  type Saved = "the pause, before the answers" | "the text after the answers" | "the state at that very moment";

  async function stoppedAfterTheResult(saved: Saved): Promise<RestartSceneAfterTheResult> {
    const life = app([callOf("a")], (ran) => [plain(ran)] as Tools);
    const stream = await run(life.agent, "x", { stream: true });
    for await (const _ of stream);
    await stream.completed;
    let text = stream.state.toString();
    const { native } = input.answers(stream.state, [{ forInputId: "in1", answers: [{ askId: "approval_a", status: "resolved" }] }], { inputIds: ["in1"], started: [] });
    if (saved !== "the pause, before the answers") text = native.toString();
    const n = createOpenaiNormalizer({ invokeId: "i1", hostCompletion: true });
    const resumed = await run(life.agent, native, { stream: true });
    let shown = "";
    for await (const event of resumed) {
      const done = n.push(event as never).find((e) => e.type === "tool.done");
      if (done === undefined) continue;
      expect(done).toMatchObject({ outcome: "ok" });
      shown = JSON.stringify(Object(done).content);
      if (saved === "the state at that very moment") text = resumed.state.toString();
      break;
    }
    const before = { runs: life.ran.length, shown: JSON.parse(shown)[0].text as string };
    // The next life: another agent object, and only the text is left.
    const next = app(says("done"), (ran) => [plain(ran)] as Tools);
    const paused = { ...next, state: await RunState.fromString(next.agent, text) };
    const open = input.openAsks(paused.state);
    return {
      open,
      before,
      saved: SAVED,
      check: (given, host) => input.check(paused.state, ...named(given, host)),
      resume: async (given, host) => {
        const done = await resume(paused, ...named(given, host));
        return { ...done, modelSaw: JSON.stringify(next.read) };
      },
      // As the README says: with what the app knows of the open call.
      nextMessage: () => resume(paused, [{ messages: [{ id: "u", role: "user", content: [{ type: "text", text: "wait" }] }] }], { started: open.map(({ key }) => key) }),
    };
  }

  it.each(["the text after the answers", "the state at that very moment"] as const)("%s: the tool never runs a second time", async (saved) => {
    expect(await problemsAfterTheResult(() => stoppedAfterTheResult(saved))).toEqual([]);
    expect((await stoppedAfterTheResult(saved)).open).toHaveLength(saved === "the text after the answers" ? 1 : 0);
  });

  it("control: the pause from before the answers shows no yes, and the old one runs the tool a second time", async () => {
    const problems = await problemsAfterTheResult(() => stoppedAfterTheResult("the pause, before the answers"));
    expect(problems).toContain("a client says yes again: refused, the tool doesn't run | it went through, and the tool ran 1 times");
    expect(problems).toContainEqual(expect.stringContaining("the call isn't marked with mayHaveRun"));
  });
});

const never = () => Promise.reject(new Error("must not run"));
const actions = Object.fromEntries(["screenshot", "click", "doubleClick", "scroll", "type", "wait", "move", "keypress", "drag"].map((name) => [name, never]));
const HOSTED = { type: "hosted_tool_call", id: "h", name: "pay", arguments: "{}", status: "completed", providerData: { type: "mcp_approval_request", id: "h", server_label: "s", name: "pay", arguments: "{}" } };
const KINDS: [string, Item[], (ran: string[]) => Tools][] = [
  ["two calls of one tool", [callOf("a"), callOf("b", "a")], (ran) => [plain(ran)] as Tools],
  ["a tool whose arguments a person may change", [callOf("a")], (ran) => [editable(plain(ran), () => true)] as Tools],
  ["a shell call", [{ type: "shell_call", id: "s", callId: "c", status: "completed", action: { commands: ["ls"] } }], () => [shellTool({ shell: { run: never }, needsApproval: true })]],
  ["a patch", [{ type: "apply_patch_call", id: "p", callId: "c", status: "completed", operation: { type: "delete_file", path: "a" } }], () => [applyPatchTool({ editor: { createFile: never, updateFile: never, deleteFile: never }, needsApproval: true })]],
  ["a computer call", [{ type: "computer_call", id: "k", callId: "c", status: "completed", action: { type: "wait" } }], () => [computerTool({ computer: { environment: "browser", dimensions: [1, 1], ...actions } as never, needsApproval: true })]],
  ["a hosted request", [HOSTED], () => [hostedMcpTool({ serverLabel: "s", serverUrl: "https://s.example", requireApproval: "always" })]],
];

describe("the other kinds of call", () => {
  it.each(KINDS)("%s: the saved run shows it, nothing settles it but the app, and it doesn't run again", async (_, first, tools) => {
    const paused = await stopped(first, tools);
    const open = input.openAsks(paused.state);
    expect(open).toHaveLength(first.length);
    for (const one of open) expect(one.mayHaveRun).toBe(true);
    const yes = [{ forInputId: "in1", answers: open.map(({ ask }) => ({ askId: ask.askId, status: "resolved" })) }];
    expect(input.check(paused.state, yes, { inputIds: ["in1"], started: [] }).refused.map(({ code }) => code)).toEqual(open.map(() => "not-open"));
    expect(() => input.answers(paused.state, [], { inputIds: ["in1"], started: [] })).toThrow("incomplete");
    // Asked again: a new question for each, which takes a no.
    const again = await stopped(first, tools);
    const { asks, state } = await asked(again, open.map(({ key }) => key));
    expect(input.openAsks(state).map(({ ask, mayHaveRun }) => [ask, mayHaveRun])).toEqual(asks.map((ask) => [ask, undefined]));
    const no = await resume({ ...again, state }, asks.map(({ askId }) => ({ forInputId: "in1", answers: [{ askId, status: "declined" }] })), { inputIds: ["in1"], started: [] });
    expect(no.done.map(({ outcome }) => outcome)).toEqual(first.map(() => "denied"));
    expect(no.modelSaw).not.toContain("The server wrote this");
    const { done } = await resume(paused, [], { started: open.map(({ key }) => key) });
    expect(done).toHaveLength(first.length);
    for (const one of done) expect(one).toMatchObject({ outcome: "error", content: [{ type: "text", text: RESULT_UNKNOWN }] });
    expect(paused.ran).toEqual([]);
  });

  it("a tool that a client runs: its result isn't in the saved run, so the app says what it knows", async () => {
    const paused = await stopped([callOf("a")], (ran) => [clientTool(plain(ran))] as Tools, (open) => [{ forInputId: "in1", results: open.map(({ ask }) => ({ toolCallId: ask.toolCallId ?? "", content: [{ type: "text", text: "from the client" }] })) }]);
    expect(input.openAsks(paused.state)).toMatchObject([{ mayHaveRun: true, runBy: "client" }]);
    const { done, modelSaw } = await resume(paused, [], { inputIds: ["in1"], started: [], finished: [{ key: "a", outcome: "from the client" }] });
    expect(done).toMatchObject([{ outcome: "ok", content: [{ type: "text", text: "from the client" }] }]);
    expect(modelSaw).toContain("from the client");
  });

  it("a saved result with a key in it: clients read it without known forms of keys, the model whole", async () => {
    const paused = await stopped([callOf("a")], (ran) => [plain(ran)] as Tools);
    const key = `sk-${"Fake7739abcdef0123".repeat(2)}`;
    const { done, modelSaw } = await resume(paused, [], { inputIds: ["in1"], started: [], finished: [{ key: "a", outcome: `The new key is ${key}. Keep it.` }] });
    expect(done).toMatchObject([{ outcome: "ok", content: [{ type: "text", text: "The new key is [removed]. Keep it." }] }]);
    expect(modelSaw).toContain(key);
  });

  it("a call inside an agent that is used as a tool", async () => {
    const ran: string[] = [];
    const inner = app([callOf("deep")], () => [plain(ran, "deep")] as Tools);
    const paused = await stopped([{ ...callOf("o", "ask"), arguments: '{"input":"x"}' }], () => [inner.agent.asTool({ toolName: "ask", toolDescription: "d" })] as Tools);
    expect(input.openAsks(paused.state)).toMatchObject([{ key: "deep", mayHaveRun: true }]);
    expect(() => input.answers(paused.state, [], { inputIds: ["in1"], started: [] })).toThrow("incomplete");
    await resume(paused, [], { inputIds: ["in1"], started: ["deep"] });
    expect(ran).toEqual([]);
    expect(JSON.stringify(inner.read)).toContain(RESULT_UNKNOWN);
  });
});

it("saved before the answers: the saved run can't show it, and an empty list is the app's word that nothing had started", async () => {
  const { agent, ran } = app([callOf("a")], (list) => [plain(list)] as Tools);
  const stream = await run(agent, "x", { stream: true });
  for await (const _ of stream);
  await stream.completed;
  const state = await RunState.fromString(agent, stream.state.toString());
  expect(input.openAsks(state)[0]).not.toHaveProperty("mayHaveRun");
  await run(agent, input.answers(state, [{ forInputId: "in1", answers: [{ askId: "approval_a", status: "resolved" }] }], { inputIds: ["in1"], started: [] }).native);
  expect(ran).toEqual(["a"]);
});
