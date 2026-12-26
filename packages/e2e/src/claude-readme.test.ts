/**
 * Runs the approval example of the Claude package's README, as printed, against a
 * stand-in for the SDK's `query`. The stand-in does what Claude Code was seen to do on
 * a resume: it decides the paused call first, a tool made with `createSdkMcpServer`
 * runs only after a message, a message that arrives after a new pause drops the paused
 * call, an older version that gets the hook late asks `canUseTool` instead, and without a
 * paused call it waits for a message. Its results have the fields and values of recorded
 * ones, as far as the example reads them.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const readme = readFileSync(new URL("../../claude-agent-sdk/README.md", import.meta.url), "utf8");
const examples = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").filter((code) => code.includes("savePause"));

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
interface Example {
  askFirst: Hook;
  savePause(result: Result): string | undefined;
  endPauses(sessionId: string): void;
  answer(pauseId: string, allow: boolean, options: object): AsyncIterable<Result>;
}

/** A session: `next` are the calls that the model makes after each other. */
function app(next: Call[], o: { hookIsLate?: boolean; askedBefore?: Call[]; alreadyRun?: boolean; whileRunning?: () => Promise<void>; code?: (printed: string) => string } = {}) {
  const ran: number[] = [];
  let resumes = 0;
  let parked: Call | undefined = next.shift();
  let hook: Hook | undefined;
  const result = (stop_reason: string, call?: Call): Result =>
    ({ type: "result", subtype: "success", is_error: stop_reason === "tool_deferred_unavailable", session_id: "S", stop_reason, ...(call ? { deferred_tool_use: call } : {}) });
  const ask = async (call: Call, of: Hook | undefined) =>
    (await of?.({ hook_event_name: "PreToolUse", session_id: "S", tool_use_id: call.id, tool_name: call.name, tool_input: call.input }))?.hookSpecificOutput?.permissionDecision;
  async function* query({ prompt, options }: Query): AsyncGenerator<Result> {
    resumes++;
    const messages = typeof prompt === "string" ? [prompt][Symbol.iterator]() : prompt[Symbol.asyncIterator]();
    const call = parked;
    if (call === undefined) {
      if (!(await messages.next()).done) yield result("end_turn");
      return;
    }
    if (call.inProcess) {
      yield result("tool_deferred_unavailable", call);
      if ((await messages.next()).done) throw new Error("Claude Code returned an error result");
    }
    hook = options.hooks.PreToolUse[0]?.hooks[0];
    for (const other of o.askedBefore ?? []) expect(await ask(other, hook)).toBe("defer");
    const asked = o.hookIsLate ? undefined : await ask(call, hook);
    if (asked === "defer") return yield result("tool_deferred", call);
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
    yield result(parked ? "tool_deferred" : "end_turn", parked);
    if (!(await messages.next()).done && parked) {
      parked = undefined;
      yield result("end_turn");
    }
  }
  const printed = stripTypeScriptTypes(examples[0] ?? "").replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const example: Example = new Function("query", "isDeepStrictEqual", "randomUUID", `${(o.code ?? ((c) => c))(printed)}\nreturn { askFirst, savePause, endPauses, answer };`)(query, isDeepStrictEqual, randomUUID);
  const pauses: string[] = [];
  const save = (r: Result) => {
    const id = example.savePause(r);
    if (id !== undefined) pauses.push(id);
  };
  save(result("tool_deferred", parked));
  if (o.alreadyRun) parked = undefined;
  return {
    ran,
    pauses,
    result: (stop_reason: string) => save(result(stop_reason)),
    stop: (sessionId = "S") => example.endPauses(sessionId),
    resumes: () => resumes,
    hook: (event: object) => hook?.({ hook_event_name: "PreToolUse", session_id: "S", ...event }),
    answer: async (allow: boolean, pauseId = pauses.at(-1) ?? "") => {
      let last: string | undefined;
      for await (const m of example.answer(pauseId, allow, { hooks: { PreToolUse: [{ hooks: [example.askFirst] }] } })) {
        save(m);
        last = m.stop_reason;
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
    const a = app([call("X", 10), call("Y", 20)], { code: (c) => c.replace("prompt: prompt()", 'prompt: ""') });
    await a.answer(true);
    expect(await a.answer(true)).toBeUndefined();
    expect(a.ran).toEqual([10]);
  });

  it("takes one answer for a pause: a second one, later or changed, resumes nothing", async () => {
    for (const [one, two, ran] of [[true, true, [10]], [true, false, [10]], [false, true, []]] as const) {
      const a = app([call("X", 10)]);
      await a.answer(one);
      expect(await a.answer(two)).toBeUndefined();
      expect(a.ran).toEqual(ran);
      expect(a.resumes()).toBe(1);
    }
  });

  for (const amount of [10, 9999]) {
    it(`asks again for a repeated id with the amount ${amount}, also after a second yes while the first call runs`, async () => {
      let second: Promise<unknown> | undefined;
      const a = app([call("X", 10), call("X", amount)], { whileRunning: async () => { second ??= a.answer(true, a.pauses[0]); await second; } });
      expect(await a.answer(true)).toBe("tool_deferred");
      expect(second).toBeDefined();
      expect(a.ran).toEqual([10]);
      expect(a.resumes()).toBe(1);
    });
  }

  it("saves no pause for a tool made with createSdkMcpServer that is about to run", async () => {
    let second: Promise<unknown> | undefined;
    const a = app([call("X", 10, true)], { whileRunning: async () => { second ??= a.answer(true); await second; } });
    expect(await a.answer(true)).toBe("end_turn");
    expect(second).toBeDefined();
    expect(a.pauses).toHaveLength(1);
    expect(a.resumes()).toBe(1);
    expect(a.ran).toEqual([10]);
  });

  it("runs nothing after a stop, and leaves the pauses of other sessions open", async () => {
    const stopped = app([call("X", 10)]);
    stopped.stop();
    expect(await stopped.answer(true)).toBeUndefined();
    expect(stopped.resumes()).toBe(0);
    const other = app([call("X", 10)]);
    other.stop("another session");
    await other.answer(true);
    expect(other.ran).toEqual([10]);
  });

  it("ends a pause with the next result of its session, but not with the one before a call runs", async () => {
    const dropped = app([call("X", 10)]);
    dropped.result("end_turn");
    expect(await dropped.answer(true)).toBeUndefined();
    expect(dropped.resumes()).toBe(0);
    const open = app([call("X", 10)]);
    open.result("tool_deferred_unavailable");
    await open.answer(true);
    expect(open.ran).toEqual([10]);
  });

  it("does not use the answer to an earlier pause for the one that is open", async () => {
    const a = app([call("X", 10), call("Y", 20)]);
    await a.answer(true);
    expect(await a.answer(true, a.pauses[0])).toBeUndefined();
    expect(a.ran).toEqual([10]);
  });

  it("does not use an answer for other arguments, another tool or another call", async () => {
    const askedBefore = [call("X", 9999), { ...call("X", 10), name: "refund" }, call("Y", 10)];
    const a = app([call("X", 10)], { askedBefore });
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

  it("gives the answer through canUseTool if the hook is not asked, and the hook does not use it again", async () => {
    const yes = app([call("X", 10), call("X", 10)], { hookIsLate: true });
    expect(await yes.answer(true)).toBe("tool_deferred");
    expect(yes.ran).toEqual([10]);
    const no = app([call("X", 10)], { hookIsLate: true });
    await no.answer(false);
    expect(no.ran).toEqual([]);
  });
});
