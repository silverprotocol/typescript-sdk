/**
 * Runs the approval example of the Claude package's README, as printed, against a
 * stand-in for the SDK's `query`. The stand-in does what Claude Code was seen to do on
 * a resume: it decides the paused call first, a tool made with `createSdkMcpServer`
 * runs only after a message, a message that arrives after a new pause drops the paused
 * call, an older version that gets the hook late asks `canUseTool` instead, and without a
 * paused call it waits for a message. Its results have the fields and values of recorded
 * ones, as far as the example reads them.
 */
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { type ClaudePause, createClaudeInput, createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { AgInputRefusedError, approvalAskId, JsonValue } from "@silverprotocol/core";
import { afterEach, describe, expect, it, vi } from "vitest";

const readme = readFileSync(new URL("../../claude-agent-sdk/README.md", import.meta.url), "utf8");
const examples = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").filter((code) => code.includes("function* goOn("));

interface Call { id: string; name: string; input: { amount: number }; inProcess?: boolean }
interface Result { type: "result"; subtype: string; is_error: boolean; session_id: string; stop_reason: string; deferred_tool_use?: Call }
type Hook = (event: object) => Promise<{ hookSpecificOutput?: { permissionDecision: string } }>;
interface Query {
  prompt: string | AsyncIterable<unknown>;
  options: {
    hooks: { PreToolUse: { hooks: Hook[] }[] };
    canUseTool?: (tool: string, input: object, context: { toolUseID: string }) => Promise<{ behavior: string }>;
  };
}
interface Store { paused(): Promise<string[]>; remember(id: string): Promise<void>; save(pause: ClaudePause): Promise<void> }
interface Example {
  goOn(pause: ClaudePause, answers: object[], host: { started: string[] }, options: object, store: Store): AsyncIterable<unknown>;
}

/** A session: `next` are the calls that the model makes after each other. */
function app(next: Call[], o: { hookIsLate?: boolean; own?: (event: { tool_use_id?: string }) => Promise<{ hookSpecificOutput: { hookEventName: string; permissionDecision: string } }>; askedBefore?: [Call, string][]; alreadyRun?: boolean; whileRunning?: () => Promise<void>; code?: (printed: string) => string } = {}) {
  const ran: number[] = [];
  let resumes = 0;
  let parked: Call | undefined = next.shift();
  let hook: Hook | undefined;
  let onResult = (_: Result): void => {};
  const given = (r: Result): Result => (onResult(r), r);
  const result = (stop_reason: string, call?: Call): Result =>
    ({ type: "result", subtype: "success", is_error: stop_reason === "tool_deferred_unavailable", session_id: "S", stop_reason, ...(call ? { deferred_tool_use: call } : {}) });
  const ask = async (call: Call, of: Hook | undefined) =>
    (await of?.({ hook_event_name: "PreToolUse", session_id: "S", tool_use_id: call.id, tool_name: call.name, tool_input: call.input }))?.hookSpecificOutput?.permissionDecision;
  async function* query({ prompt, options }: Query): AsyncGenerator<Result> {
    resumes++;
    const messages = typeof prompt === "string" ? [prompt][Symbol.iterator]() : prompt[Symbol.asyncIterator]();
    const call = parked;
    if (call === undefined) {
      if (!(await messages.next()).done) yield given(result("end_turn"));
      return;
    }
    if (call.inProcess) {
      yield given(result("tool_deferred_unavailable", call));
      if ((await messages.next()).done) throw new Error("Claude Code returned an error result");
    }
    const all = options.hooks.PreToolUse.flatMap(({ hooks }) => hooks);
    // As Claude Code: every hook is asked, and a refusal wins, then a pause.
    hook = async (event) => {
      const said = await Promise.all(all.map((one) => one(event)));
      return ["deny", "defer", "allow"].flatMap((d) => said.filter((x) => x.hookSpecificOutput?.permissionDecision === d))[0] ?? {};
    };
    for (const [other, said] of o.askedBefore ?? []) expect(await ask(other, hook)).toBe(said);
    const asked = o.hookIsLate ? undefined : await ask(call, hook);
    if (asked === "defer") return yield given(result("tool_deferred", call));
    const allowed = asked === undefined ? (await options.canUseTool?.(call.name, call.input, { toolUseID: call.id }))?.behavior === "allow" : asked === "allow";
    if (allowed) {
      await o.whileRunning?.();
      ran.push(call.input.amount);
    }
    parked = next.shift();
    if (parked && (await ask(parked, hook)) === "allow") {
      ran.push(parked.input.amount);
      parked = undefined;
    }
    yield given(result(parked ? "tool_deferred" : "end_turn", parked));
    if (!(await messages.next()).done && parked) {
      parked = undefined;
      yield given(result("end_turn"));
    }
  }
  const printed = stripTypeScriptTypes(examples[0] ?? "").replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const example: Example = new Function("query", "createClaudeInput", "createClaudeNormalizer", `${(o.code ?? ((c) => c))(printed)}\nreturn { goOn };`)(query, createClaudeInput, createClaudeNormalizer);
  const input = createClaudeInput();
  const pauses: ClaudePause[] = [];
  const ids = new Set<string>(parked ? [parked.id] : []);
  const isStepOf = (pause: ClaudePause) => pause.type === "parked" && pause.resumedWith !== undefined;
  const store: Store = {
    paused: async () => [...ids],
    remember: async (id) => void ids.add(id),
    // One server can win: only an open pause takes a step.
    save: async (pause) => {
      const last = pauses.at(-1);
      if (last === undefined || isStepOf(last)) throw new Error("another server was first");
      pauses[pauses.length - 1] = pause;
    },
  };
  let last: string | undefined;
  onResult = (r) => {
    last = r.stop_reason;
    if (r.stop_reason === "tool_deferred" && r.deferred_tool_use) pauses.push({ type: "parked", sessionId: "S", call: { ...r.deferred_tool_use, input: { ...r.deferred_tool_use.input } }, inputIds: ["in1"] });
  };
  onResult(result("tool_deferred", parked));
  if (o.alreadyRun) parked = undefined;
  return {
    ran,
    pauses,
    resumes: () => resumes,
    hook: (event: object) => hook?.({ hook_event_name: "PreToolUse", session_id: "S", ...event }),
    /** The reason of the last result, or why the answer was refused. */
    answer: async (allow: boolean, pause = pauses.at(-1)) => {
      if (pause === undefined) throw new Error("no pause");
      const [askId = pause.type === "parked" ? approvalAskId(pause.call.id, { pause: pause.sessionId, toolName: pause.call.name, arguments: JsonValue.parse(pause.call.input) }) : ""] = input.openAsks(pause).map(({ ask }) => ask.askId);
      last = undefined;
      try {
        for await (const _ of example.goOn(pause, [{ forInputId: "in1", answers: [{ askId, status: allow ? "resolved" : "declined" }] }], { started: [] }, o.own ? { hooks: { PreToolUse: [{ hooks: [o.own] }] } } : {}, store));
      } catch (error) {
        return error instanceof AgInputRefusedError ? `refused: ${error.refused.map(({ code }) => code).join()}` : String(error);
      }
      return last;
    },
  };
}
const call = (id: string, amount: number, inProcess = false): Call => ({ id, name: "pay", input: { amount }, inProcess });

describe("the approval example in the Claude README", () => {
  afterEach(() => void vi.useRealTimers());
  it("is printed once", () => expect(examples).toHaveLength(1));

  for (const [first, second] of [[false, false], [false, true], [true, false], [true, true]] as const) {
    const kinds = `${first ? "in-process" : "other"} tool, then ${second ? "in-process" : "other"} tool`;
    it(`keeps a second pause open: ${kinds}`, async () => {
      const a = app([call("X", 10, first), call("Y", 20, second)]);
      expect(await a.answer(true)).toBe("tool_deferred");
      expect(a.ran).toEqual([10]);
      expect(await a.answer(true)).toBe("end_turn");
      expect(a.ran).toEqual([10, 20]);
    });
    it(`runs no refused call: ${kinds}`, async () => {
      const a = app([call("X", 10, first), call("Y", 20, second)]);
      await a.answer(false);
      await a.answer(false);
      expect(a.ran).toEqual([]);
      expect(a.resumes()).toBe(2);
    });
  }

  it("loses the second call if the resume has a string as its prompt", async () => {
    const a = app([call("X", 10), call("Y", 20)], { code: (c) => c.replace("prompt: prompt(), options: { ...(await", 'prompt: "", options: { ...(await') });
    await a.answer(true);
    expect(await a.answer(true)).toBe("end_turn");
    expect(a.ran).toEqual([10]);
  });

  it("takes one answer for a pause: a second one, later or changed, resumes nothing", async () => {
    for (const [one, two, ran] of [[true, true, [10]], [true, false, [10]], [false, true, []]] as const) {
      const a = app([call("X", 10)]);
      await a.answer(one);
      expect(await a.answer(two)).toContain("not-open");
      expect(a.ran).toEqual(ran);
      expect(a.resumes()).toBe(1);
    }
  });

  it("two servers with the same yes: one of them runs the call", async () => {
    let second: Promise<unknown> | undefined;
    const a = app([call("X", 10)], { whileRunning: async () => { second ??= a.answer(true, first); await second; } });
    const [first] = a.pauses;
    expect(await a.answer(true)).toBe("end_turn");
    expect(await second).toContain("another server was first");
    expect(a.ran).toEqual([10]);
    expect(a.resumes()).toBe(1);
  });

  it("does not use the answer to an earlier pause for the one that is open", async () => {
    const a = app([call("X", 10), call("Y", 20)]);
    await a.answer(true);
    expect(await a.answer(true, a.pauses[0])).toContain("not-open");
    expect(a.ran).toEqual([10]);
  });

  it("does not use an answer for other arguments or another tool, and another call waits", async () => {
    const a = app([call("X", 10)], { askedBefore: [[call("X", 9999), "deny"], [{ ...call("X", 10), name: "refund" }, "deny"], [call("Y", 10), "defer"]] });
    await a.answer(true);
    expect(a.ran).toEqual([10]);
  });

  it("keeps the app's own hook: what it refuses doesn't run, also after a yes", async () => {
    const asked: string[] = [];
    const policy = async (event: { tool_use_id?: string }) => {
      asked.push(event.tool_use_id ?? "");
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } };
    };
    const a = app([call("X", 10)], { own: policy });
    await a.answer(true);
    expect(asked).toEqual(["X"]);
    expect(a.ran).toEqual([]);
  });

  it("refuses a call id that comes a second time", async () => {
    const a = app([call("X", 10), call("X", 10)]);
    await a.answer(true);
    expect(a.ran).toEqual([10]);
  });

  it("refuses a subagent's call and says why", async () => {
    const a = app([call("X", 10)]);
    await a.answer(false);
    const said = await a.hook({ tool_use_id: "Y", tool_name: "pay", tool_input: { amount: 1 }, agent_id: "a1" });
    expect(said?.hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("main agent") });
  });

  it("ends by itself if the session has no paused call", async () => {
    vi.useFakeTimers();
    const a = app([call("X", 10)], { alreadyRun: true });
    const ended = a.answer(true);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await ended).toBeUndefined();
    expect(a.resumes()).toBe(1);
  });

  it("gives the answer through canUseTool if the hook is not asked", async () => {
    const yes = app([call("X", 10)], { hookIsLate: true });
    await yes.answer(true);
    expect(yes.ran).toEqual([10]);
    const no = app([call("X", 10)], { hookIsLate: true });
    await no.answer(false);
    expect(no.ran).toEqual([]);
  });
});

describe("the README's example of a message into a running run", () => {
  type Said = { type: string; [k: string]: unknown };
  const [code = ""] = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").filter((one) => one.includes("function openRun("));
  /** Claude Code as it was seen: each message is reported as completed when its answer has ended, and it goes on until the prompt ends. */
  function open(pauses = false) {
    const read: string[] = [];
    async function* query({ prompt }: { prompt: AsyncIterable<{ uuid: string }> }): AsyncGenerator<Said> {
      for await (const { uuid } of prompt) {
        read.push(uuid);
        yield { type: "assistant", uuid: `u${read.length}`, session_id: "S", parent_tool_use_id: null, message: { id: `m${read.length}`, type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "x" }], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } };
        yield { type: "result", subtype: "success", is_error: false, session_id: "S", stop_reason: pauses ? "tool_deferred" : "end_turn", result: "x", usage: {}, modelUsage: {}, permission_denials: [] };
        yield { type: "command_lifecycle", command_uuid: uuid, state: "completed", uuid: `l${read.length}`, session_id: "S" };
      }
    }
    const printed = stripTypeScriptTypes(code).replace(/^import .*$/gm, "").replace(/^export /gm, "");
    const make: (...given: unknown[]) => { send(messages: object[]): boolean; events(): AsyncIterable<{ type: string }> } = new Function("query", "createClaudeInput", `${printed}\nreturn openRun;`)(query, createClaudeInput);
    return { run: make({}, createClaudeNormalizer()), read };
  }
  const say = (id: string): object[] => [{ id, role: "user", content: [{ type: "text", text: "x" }] }];

  it("takes a second message while the run goes on, and ends by itself after the last answer", async () => {
    const { run, read } = open();
    expect(run.send(say("a"))).toBe(true);
    const ends: string[] = [];
    for await (const e of run.events()) {
      if (e.type !== "turn.done") continue;
      ends.push(e.type);
      if (ends.length === 1) expect(run.send(say("b"))).toBe(true);
    }
    expect([ends.length, read.length, run.send(say("c"))]).toEqual([2, 2, false]);
  });
  it("takes none after a pause", async () => {
    const { run, read } = open(true);
    run.send(say("a"));
    for await (const e of run.events()) if (e.type === "turn.done") expect(run.send(say("b"))).toBe(false);
    expect(read).toHaveLength(1);
  });
});
