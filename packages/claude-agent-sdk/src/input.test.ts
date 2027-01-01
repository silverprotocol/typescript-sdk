// From an AgJSON input to the SDK's own calls: what goes through, and what is refused before anything has changed.
import type { HookCallback, PermissionResult, PreToolUseHookInput, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { approvalAskId, ASKED_AGAIN, NOT_RUN, Reducer, type AgHostWord, AgInputRefusedError, type AgMessage, type JsonValue, NOT_ALL_SHOWN, RESULT_UNKNOWN } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudeGiven, type ClaudeInputConverter, type ClaudePause, type ClaudeRun, createClaudeInput, createClaudeNormalizer } from "./index.js";

/** The id of the question for the parked call. */
const PARKED = approvalAskId("t1", { pause: "s1", toolName: "mcp__app__pay", arguments: { amount: 5 } });
const NOBODY: AgHostWord = { started: [] };
const parked = (name = "mcp__app__pay", input: { [k: string]: unknown } = { amount: 5 }): ClaudePause => ({ type: "parked", sessionId: "s1", call: { id: "t1", name, input }, inputIds: ["in1"] });
const waiting = (...ids: string[]): ClaudePause => ({ type: "waiting", calls: ids.map((id, i) => ({ toolUseID: id, toolName: "mcp__app__pay", input: { amount: 5 }, askId: `ask-${i}`, waitsFor: "permission" })) });
const client = (id = "t1"): ClaudePause => ({ type: "waiting", calls: [{ toolUseID: id, toolName: "mcp__page__pick", input: {}, askId: "ask-0", waitsFor: "result" }] });
const answer = (askId: string, more: { [k: string]: JsonValue } = {}): ClaudeGiven => ({ forInputId: "in1", answers: [{ askId, status: "resolved", ...more }] });
const yes = (more: { [k: string]: JsonValue } = {}): ClaudeGiven => answer(PARKED, more);
const plain = createClaudeInput();
/** A yes to the one question of this pause, whatever it asks. */
const yesTo = (pause: ClaudePause, more: { [k: string]: JsonValue } = {}): ClaudeGiven => answer(plain.openAsks(pause).map(({ ask }) => ask.askId).join(), more);
const amounts = createClaudeInput({ readInput: (_, input) => (typeof input["amount"] === "number" ? { amount: Math.round(input["amount"]) } : undefined) });

/** The codes and places of what a set was refused for. */
function refused(converter: ClaudeInputConverter, pause: ClaudePause, given: ClaudeGiven[], host: AgHostWord = NOBODY): string[] {
  try {
    converter.answers(pause, given, host);
  } catch (error) {
    if (error instanceof AgInputRefusedError) return error.refused.map(({ path, code }) => `${code} ${path.join(".")}`.trim());
    throw error;
  }
  return [];
}

describe("the open questions of a pause", () => {
  it("a parked call has the ask of the stream, and a key from ids", () => {
    const n = createClaudeNormalizer();
    const result = { type: "result", subtype: "success", is_error: false, result: "", uuid: "u1", session_id: "s1", stop_reason: "tool_deferred", terminal_reason: "tool_deferred", deferred_tool_use: { id: "t1", name: "mcp__app__pay", input: { amount: 5 } }, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [], total_cost_usd: 0 };
    const [ask] = n.push(result).flatMap((e) => (e.type === "hitl.ask" ? [e] : []));
    const [open] = plain.openAsks(parked());
    expect(open).toEqual({ key: 's1/["in1"]/t1', ask: { askId: PARKED, kind: "approval", toolCallId: "t1", message: NOT_ALL_SHOWN }, toolCall: { name: "mcp__app__pay", serverName: "app", input: { amount: 5 } } });
    expect({ askId: ask?.askId, kind: ask?.kind, toolCallId: ask?.toolCallId, message: ask?.message }).toEqual(open?.ask);
  });
  it("waiting calls have the app's ids; a call that waits for the client's result says so", () => {
    expect(plain.openAsks(waiting("t1", "t2")).map(({ key, ask }) => [key, ask.askId, ask.toolCallId])).toEqual([["t1/ask-0", "ask-0", "t1"], ["t2/ask-1", "ask-1", "t2"]]);
    expect(plain.openAsks(client())).toEqual([{ key: "t1/ask-0", ask: { askId: "ask-0", kind: "form", toolCallId: "t1", duringRun: true }, toolCall: { name: "mcp__page__pick", serverName: "page", input: expect.any(Object) }, runBy: "client" }]);
    expect(createClaudeInput({ clientTools: ["mcp__app__pay"] }).openAsks(parked())[0]?.runBy).toBe("client");
  });
});

describe("an answer", () => {
  it("yes: the saved call, unchanged", () => {
    const { native, report } = plain.answers(parked(), [yes()], NOBODY);
    expect(native).toEqual({ type: "parked", sessionId: "s1", call: { id: "t1", name: "mcp__app__pay", input: { amount: 5 } }, hook: { hookEventName: "PreToolUse", permissionDecision: "allow" }, permission: { behavior: "allow", updatedInput: { amount: 5 } }, was: "yes" });
    expect(report).toEqual([]);
  });
  it("no: with the person's reason, or a fixed text; a dismissal is a no, and its reason stays here", () => {
    const said = (more: { [k: string]: JsonValue }) => plain.answers(parked(), [yes(more)], NOBODY);
    expect(said({ status: "declined", reason: "too much" }).native).toMatchObject({ hook: { permissionDecision: "deny", permissionDecisionReason: "too much" }, permission: { behavior: "deny", message: "too much" } });
    expect(said({ status: "declined" }).native).toMatchObject({ permission: { behavior: "deny", message: "The user declined." } });
    const dismissed = said({ status: "cancelled", reason: "planted" });
    expect(dismissed.native).toMatchObject({ permission: { behavior: "deny" } });
    expect(JSON.stringify(dismissed.native)).not.toContain("planted");
    expect(dismissed.notApplied.map(({ path }) => path.join("."))).toEqual(["0.answers.0.reason"]);
  });
  it("an edit runs only if the tool's schema leaves it as the person wrote it", () => {
    expect(amounts.answers(parked(), [yes({ reply: { amount: 7 } })], NOBODY).native).toMatchObject({ hook: { permissionDecision: "allow", updatedInput: { amount: 7 } }, permission: { behavior: "allow", updatedInput: { amount: 7 } } });
    const edits: JsonValue[] = [{ amount: 7.4 }, { amount: "7" }, { amount: 7, to: "x" }, {}, "7", null];
    for (const reply of edits) expect(refused(amounts, parked(), [yes({ reply })]), JSON.stringify(reply)).toContain("edit-not-applicable 0.answers.0.reply");
    expect(refused(plain, parked(), [yes({ reply: { amount: 7 } })])).toContain("edit-not-applicable 0.answers.0.reply");
    expect(plain.answers(parked(), [yes({ reply: { amount: 5 } })], NOBODY).native).toMatchObject({ hook: { permissionDecision: "allow" } });
  });
  it("an edit that takes every argument away is refused, also where the schema takes it: a live prompt would run the original", () => {
    const any = createClaudeInput({ readInput: (_, input) => input });
    for (const pause of [parked(), waiting("t1")]) expect(refused(any, pause, [answer(pause.type === "parked" ? PARKED : "ask-0", { reply: {} })])).toContain("edit-not-applicable 0.answers.0.reply");
  });
  it("a question needs a choice for each of its questions, and nothing beside them", () => {
    const ask = parked("AskUserQuestion", { questions: [{ question: "Size?" }, { question: "Colour?" }] });
    const answers = { "Size?": "L", "Colour?": "red" };
    expect(plain.answers(ask, [yesTo(ask, { reply: { answers } })], NOBODY).native).toMatchObject({ hook: { permissionDecision: "allow", updatedInput: { answers } } });
    const others: JsonValue[] = [{ answers: { "Size?": "L" } }, { answers: { ...answers, "More?": "x" } }, { answers: { ...answers, "Size?": 1 } }, { answers, questions: [] }, "L"];
    for (const reply of others) expect(refused(plain, ask, [yesTo(ask, { reply })]), JSON.stringify(reply)).toContain("reply-not-applicable 0.answers.0.reply");
    expect(refused(plain, ask, [yesTo(ask)])).toContain("reply-not-applicable 0.answers.0.reply");
  });
  it("counts for its own question only, once, and all of a pause go together", () => {
    expect(refused(plain, parked(), [answer(PARKED.replace("t1", "t2"))])).toEqual(["not-open 0.answers.0.askId", "incomplete"]);
    expect(refused(plain, parked(), [yes(), yes()])).toEqual(["twice 1.answers.0.askId"]);
    expect(refused(plain, parked(), [])).toEqual(["incomplete"]);
    expect(refused(plain, waiting("t1", "t2"), [answer("ask-0")])).toEqual(["incomplete"]);
    expect(plain.check(waiting("t1", "t2"), [answer("ask-0")], NOBODY).missing.map(({ key }) => key)).toEqual(["t2/ask-1"]);
    expect(refused(plain, { type: "waiting", calls: [] }, [])).toEqual(["incomplete"]);
  });
  it("two calls with one id: both get a no", () => {
    const { native } = plain.answers(waiting("t1", "t1"), [answer("ask-0")], NOBODY);
    expect(native.type === "waiting" ? native.permissions.map(({ permission }) => permission.behavior) : []).toEqual(["deny", "deny"]);
  });
  it("a message beside it is refused: Claude Code would drop the paused call", () => {
    const messages: AgMessage[] = [{ id: "m", role: "user", content: [{ type: "text", text: "and hurry" }] }];
    expect(refused(plain, parked(), [{ ...yes(), messages }])).toEqual(["message-beside-answers 0.messages"]);
  });
});

describe("what the app says", () => {
  it("wins over an answer, and has to say which calls may have run", () => {
    const { native, report, notApplied } = plain.answers(parked(), [yes()], { started: ['s1/["in1"]/t1'] });
    expect(native).toMatchObject({ hook: { permissionDecision: "deny" }, permission: { behavior: "deny" } });
    expect(report).toHaveLength(1);
    expect(notApplied).toHaveLength(1);
    expect(plain.answers(parked(), [yes()], { started: [], deny: ['s1/["in1"]/t1'] }).native).toMatchObject({ permission: { behavior: "deny" } });
    expect(refused(plain, parked(), [yes()], { started: [], finished: [{ key: 's1/["in1"]/t1', outcome: "x" }] })).toContain("not-offered host.finished");
    // @ts-expect-error the types ask for it
    expect(refused(plain, parked(), [yes()], {})).toEqual(["started-missing host.started"]);
  });
  it("a call that may have run is recorded as failed, not as refused", () => {
    const { report, native } = plain.answers(parked(), [], { started: ['s1/["in1"]/t1'] });
    const text = native.type === "parked" && native.permission.behavior === "deny" ? native.permission.message : "";
    const no = { type: "user", uuid: "u2", session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: text, is_error: true }] }, tool_result_meta: [{ id: "t1", non_execution_kind: "permission-rule" }] };
    const outcomeAfter = (first: readonly JsonValue[]) => {
      const n = createClaudeNormalizer();
      return [...first, no].flatMap((native1) => n.push(native1)).flatMap((e) => (e.type === "tool.done" ? [{ outcome: e.outcome, isError: e.isError, content: e.content }] : []));
    };
    // The client reads one sentence, the same on every package; what to do next is said to the model alone.
    expect(outcomeAfter(report)).toEqual([{ outcome: "error", isError: true, content: [{ type: "text", text: RESULT_UNKNOWN }] }]);
    expect(text).not.toBe(RESULT_UNKNOWN);
    expect(outcomeAfter([])).toMatchObject([{ outcome: "denied" }]);
    expect(createClaudeNormalizer().push({ type: "__host_started__" })).toMatchObject([{ type: "error", code: "malformed_host_report" }]);
  });
});

describe("a call that was answered before the server stopped", () => {
  const KEY = 's1/["in1"]/t1';
  const step = (reply?: JsonValue) => {
    const { native } = amounts.answers(parked(), [yes(reply !== undefined ? { reply } : {})], NOBODY);
    if (native.type !== "parked") throw new Error("no step");
    return native;
  };
  const stopped = (resumedWith: unknown): ClaudePause => Object.assign(parked(), { resumedWith });

  it("is no open question, for anybody but the app", () => {
    const pause = stopped(step());
    expect(plain.openAsks(pause)).toMatchObject([{ key: KEY, mayHaveRun: true }]);
    expect(plain.openAsks(parked())[0]).not.toHaveProperty("mayHaveRun");
    expect(refused(plain, pause, [yes()])).toContain("not-open 0.answers.0.askId");
    expect(refused(plain, pause, [])).toEqual(["incomplete"]);
  });
  it("a saved step that says that nothing is known does not open the question again after a second stop", () => {
    const { native, report } = plain.answers(stopped(step()), [], { started: [KEY] });
    expect(native).toMatchObject({ was: "unknown", hook: { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining(RESULT_UNKNOWN) } });
    expect(report).toEqual([{ type: "__host_started__", toolCallId: "t1" }]);
    expect(plain.openAsks(stopped(native))).toMatchObject([{ mayHaveRun: true }]);
  });
  it("a no stays a no: nothing is open, a later yes finds nothing, and the run goes on with the no", () => {
    const { native } = plain.answers(parked(), [answer(PARKED, { status: "declined", reason: "Too much." })], NOBODY);
    expect(native).toMatchObject({ was: "no" });
    expect(plain.openAsks(stopped(native))).toEqual([]);
    expect(refused(plain, stopped(native), [yes()])).toContain("not-open 0.answers.0.askId");
    expect(plain.answers(stopped(native), [], NOBODY).native).toEqual(native);
  });
  it("what can't be read there, or belongs to another call, counts as an answer and is never run", () => {
    const no = { ...step(), was: "no" };
    const others = [true, "yes", {}, { ...step(), sessionId: "s2" }, no, { ...no, call: { ...step().call, input: { amount: 9 } } }, { type: "waiting", permissions: [], results: [] }];
    for (const other of others) {
      const pause = stopped(other);
      expect(plain.openAsks(pause), JSON.stringify(other)).toMatchObject([{ mayHaveRun: true }]);
      expect(refused(plain, pause, [yes()])).toContain("not-open 0.answers.0.askId");
      expect(plain.answers(pause, [], { started: [KEY] }).native).toMatchObject({ permission: { behavior: "deny" } });
    }
  });
  it("a saved result goes on only for a tool of the client, in the form that its handler returns", () => {
    const client = createClaudeInput({ clientTools: [parked().type === "parked" ? "mcp__app__pay" : ""], clientCalls: true });
    const outcome = { content: [{ type: "text", text: "saved" }], isError: false };
    const finished = (value: unknown) => ({ started: [], finished: [{ key: KEY, outcome: value }] });
    expect(client.answers(stopped(step()), [], finished(outcome)).native).toMatchObject({ result: outcome });
    for (const bad of ["saved", {}, { content: "x", isError: false }]) expect(refused(client, stopped(step()), [], finished(bad))).toContain("not-offered host.finished");
    expect(refused(plain, stopped(step()), [], finished(outcome))).toContain("not-offered host.finished");
  });
});

describe("asking again", () => {
  const { native: old } = amounts.answers(parked(), [yes({ reply: { amount: 7 } })], NOBODY);
  const stopped = (): ClaudePause => Object.assign(parked(), { resumedWith: old });
  const askedNow = () => {
    const { native, report } = plain.askAgain(stopped(), ['s1/["in1"]/t1']);
    const [ask] = plain.openAsks(native);
    if (ask === undefined) throw new Error("no question");
    return { native, report, ask };
  };

  it("opens the question anew: another id and key, the call as the model made it, and nothing of the old yes", () => {
    const { native, ask } = askedNow();
    expect(ask).toMatchObject({ ask: { kind: "approval", toolCallId: "t1" } });
    expect(ask.ask.message).toBe(`${ASKED_AGAIN} Do you want mcp__app__pay to run now?\n${NOT_ALL_SHOWN}`);
    expect(ask.ask).not.toHaveProperty("reason");
    expect(ask.key).not.toBe('s1/["in1"]/t1');
    expect(ask).not.toHaveProperty("mayHaveRun");
    expect(JSON.stringify(native)).not.toMatch(/resumedWith|"amount":7/);
    expect(refused(plain, native, [yes()])).toContain("not-open 0.answers.0.askId");
    expect(plain.answers(native, [answer(ask.ask.askId)], NOBODY).native).toMatchObject({ was: "yes", hook: { permissionDecision: "allow" }, call: { input: { amount: 5 } } });
    expect(askedNow().ask.ask.askId).not.toBe(ask.ask.askId);
  });
  it("a client gets it as a turn that waits, on the session's thread, and nothing says that somebody refused", () => {
    const { report, ask } = askedNow();
    const n = createClaudeNormalizer();
    const evs = [...report.flatMap((one) => n.push(one)), ...n.flush()];
    expect(evs.map((e) => e.type)).toEqual(["turn.start", "hitl.ask", "turn.done"]);
    expect(evs[0]).toMatchObject({ threadId: "s1" });
    expect(evs[1]).toMatchObject(ask.ask);
    expect(evs[2]).toMatchObject({ outcome: { type: "paused", asks: [ask.ask] }, finishReason: "paused" });
    expect(createClaudeNormalizer().push({ type: "__host_asked_again__", ask: { planted: 1 } })).toMatchObject([{ type: "error", code: "malformed_host_report" }]);
  });
  it("one that no client got can be shown again: the same question, nothing to save, and a turn of its own", () => {
    const { native, report, ask } = askedNow();
    const again = plain.askAgain(native, [ask.key]);
    expect(again.native).toEqual(native);
    expect(again.report).toEqual(report);
    const fold = new Reducer();
    for (let i = 0; i < 2; i++) {
      const n = createClaudeNormalizer();
      for (const e of [...report.flatMap((one) => n.push(one)), ...n.flush()]) fold.push(e);
    }
    expect(fold.needsResync).toBe(false);
  });
  it("speaks of an approval only where one is known", () => {
    const pause: ClaudePause = Object.assign(parked(), { resumedWith: { ...old, was: "unknown" } });
    expect(plain.openAsks(plain.askAgain(pause, ['s1/["in1"]/t1']).native)[0]?.ask.message).toBe(`${NOT_RUN} Do you want mcp__app__pay to run now?\n${NOT_ALL_SHOWN}`);
  });
  it("two questions stand in turns of their own, also where every normalizer has the same invokeId", () => {
    const turns = [askedNow(), askedNow()].map(({ report }) => createClaudeNormalizer({ invokeId: "i" }).push(report[0] ?? null).find((e) => e.type === "turn.start"));
    expect(turns[0]?.type === "turn.start" && turns[0].turnId).not.toBe(turns[1]?.type === "turn.start" && turns[1].turnId);
  });
  it("only for a call that had its answer, and not for one that waited in the process", () => {
    const codes = (doing: () => unknown): string[] => {
      try {
        doing();
      } catch (error) {
        if (error instanceof AgInputRefusedError) return error.refused.map(({ code }) => code);
      }
      return [];
    };
    expect(codes(() => plain.askAgain(parked(), ['s1/["in1"]/t1']))).toEqual(["reply-not-applicable"]);
    expect(codes(() => plain.askAgain(stopped(), []))).toEqual(["incomplete"]);
    expect(codes(() => plain.askAgain(waiting("t1"), ["t1/ask-0"]))).toEqual(["not-offered"]);
  });
  it("a saved question that can't be read is a yes to nothing", () => {
    for (const asked of [{}, { askId: "", kind: "approval", toolCallId: "t1" }, { askId: "x", kind: "approval", toolCallId: "t2" }]) {
      const pause: ClaudePause = Object.assign(parked(), { asked });
      expect(plain.answers(pause, [yes()], NOBODY).native, JSON.stringify(asked)).toMatchObject({ permission: { behavior: "deny" } });
    }
  });
});

describe("the callbacks of a run", () => {
  const signal = new AbortController().signal;
  const event = (id: string, more: Partial<PreToolUseHookInput> = {}): PreToolUseHookInput => ({ hook_event_name: "PreToolUse", session_id: "s1", transcript_path: "", cwd: "", tool_name: "mcp__app__pay", tool_input: { amount: 5 }, tool_use_id: id, ...more });
  const setup = (run: Partial<ClaudeRun> = {}) => {
    const stored: string[] = [];
    const reports: JsonValue[] = [];
    const { hooks, canUseTool } = plain.calls({ paused: [], remember: (id) => void stored.push(id), report: (one) => void reports.push(one), ...run });
    const [hook] = hooks.PreToolUse[0].hooks;
    return {
      stored,
      reports,
      hook: async (one: PreToolUseHookInput) => {
        const said = await hook(one, one.tool_use_id, { signal });
        const output = "hookSpecificOutput" in said ? said.hookSpecificOutput : undefined;
        return output?.hookEventName === "PreToolUse" ? output.permissionDecision : undefined;
      },
      prompt: async (id: string, input: { [k: string]: unknown } = { amount: 5 }) => (await canUseTool("mcp__app__pay", input, { signal, toolUseID: id, requestId: "r" }))?.behavior,
    };
  };
  const stepOf = (given: ClaudeGiven) => {
    const { native } = amounts.answers(parked(), [given], NOBODY);
    if (native.type !== "parked") throw new Error("no step");
    return native;
  };
  const allow: HookCallback = async () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });

  it("a new call waits for a person, and its id is stored before it does; if that fails it is refused", async () => {
    const run = setup();
    expect(await run.hook(event("t9"))).toBe("defer");
    expect(run.stored).toEqual(["t9"]);
    expect([await run.hook(event("t9")), await run.prompt("t9")]).toEqual(["deny", "deny"]);
    expect(await setup({ remember: () => Promise.reject(new Error("down")) }).hook(event("t9"))).toBe("deny");
    expect(await run.prompt("t8")).toBe("deny");
  });
  it("an old call never runs, whatever the app's own callbacks allow, and a client reads no refusal", async () => {
    const mine = { hook: allow, canUseTool: async (_: string, updatedInput: { [k: string]: unknown }) => ({ behavior: "allow" as const, updatedInput }) };
    const old: [ClaudeRun["paused"][number], string][] = [["t1", "__host_started__"], [parked(), "__host_not_run__"], [Object.assign(parked(), { resumedWith: stepOf(yes()) }), "__host_started__"]];
    for (const [one, type] of old) {
      const run = setup({ paused: [one], ...mine });
      expect(await run.hook(event("t1"))).toBe("deny");
      expect(await run.prompt("t1")).toBe("deny");
      expect(run.reports).toEqual([{ type, toolCallId: "t1" }, { type, toolCallId: "t1" }]);
      expect([await run.hook(event("t2")), await run.prompt("t2")]).toEqual(["allow", "allow"]);
    }
  });
  it("with a list that can't be read no call runs, not even the one that a person has just approved", async () => {
    const readable = setup({ paused: ["t1"], step: stepOf(yes()) });
    expect(await readable.hook(event("t1"))).toBe("allow");
    for (const paused of [null, [42], [{}], [""], "t1", { 0: "t1" }, undefined]) for (const step of [stepOf(yes()), undefined]) {
      const run = (): ReturnType<typeof setup> => setup(Object.assign({ paused: [] }, { paused }, step !== undefined ? { step } : {}));
      expect(await run().hook(event("t1")), JSON.stringify(paused)).toBe("deny");
      expect(await run().prompt("t1"), JSON.stringify(paused)).toBe("deny");
      expect(await run().hook(event("t9"))).toBe("deny");
    }
  });
  it("an old call is refused also if the app's report throws", async () => {
    const run = setup({ paused: ["t1"], report: () => { throw new Error("down"); } });
    expect([await run.hook(event("t1")), await run.prompt("t1")]).toEqual(["deny", "deny"]);
  });
  describe("the app's own rules, in canUseTool", () => {
    const rules = (...says: (boolean | "throws" | { [k: string]: unknown })[]) => {
      const seen: { [k: string]: unknown }[] = [];
      const canUseTool: NonNullable<ClaudeRun["canUseTool"]> = async (_, input) => {
        seen.push(input);
        const said = says[Math.min(seen.length, says.length) - 1];
        if (said === "throws") throw new Error("down");
        return said === false ? { behavior: "deny", message: "policy" } : { behavior: "allow", updatedInput: typeof said === "object" ? said : input };
      };
      return { seen, canUseTool };
    };
    it("refuse a new call before it pauses, also where the rules can't be asked; and nothing is stored", async () => {
      for (const says of [false, "throws"] as const) {
        const run = setup({ canUseTool: rules(says).canUseTool });
        expect(await run.hook(event("t9"))).toBe("deny");
        expect(run.stored).toEqual([]);
      }
      expect(await setup({ canUseTool: rules(true).canUseTool }).hook(event("t9"))).toBe("defer");
    });
    it("win over a person's yes, in both places, and are asked about the arguments that would run", async () => {
      for (const says of [false, "throws"] as const) for (const first of ["hook", "prompt"] as const) {
        const { seen, canUseTool } = rules(says);
        const run = setup({ step: stepOf(yes({ reply: { amount: 7 } })), canUseTool });
        expect(first === "hook" ? await run.hook(event("t1")) : await run.prompt("t1")).toBe("deny");
        expect(seen).toEqual([{ amount: 7 }]);
        expect(first === "hook" ? await run.prompt("t1", { amount: 7 }) : await run.hook(event("t1"))).toBe("deny");
      }
    });
    it("alone let no new call run where the hook was not asked; and with a hook of the app's, an error in them is a no", async () => {
      expect(await setup({ canUseTool: rules(true).canUseTool }).prompt("t9")).toBe("deny");
      const defers: HookCallback = async () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } });
      expect(await setup({ hook: defers, canUseTool: rules("throws").canUseTool }).prompt("t9")).toBe("deny");
      expect(await setup({ hook: defers, canUseTool: rules(true).canUseTool }).prompt("t9")).toBe("allow");
    });
    describe.each([["the yes", undefined], ["a yes with an edit", { amount: 7 }]] as const)("after %s", (_, reply) => {
      const approved: { [k: string]: JsonValue } = reply ?? { amount: 5 };
      const step = stepOf(yes(reply === undefined ? {} : { reply }));
      type Rule = (input: Record<string, unknown>) => Record<string, unknown> | undefined;
      const ask = async (rule: Rule, first: "hook" | "prompt"): Promise<unknown> => {
        const { hooks, canUseTool } = plain.calls({ paused: ["t1"], remember: () => {}, step, canUseTool: async (_tool, input) => ({ behavior: "allow", updatedInput: rule(input) }) });
        const options = { signal, toolUseID: "t1", requestId: "r" };
        return first === "hook" ? hooks.PreToolUse[0].hooks[0](event("t1"), "t1", { signal }) : canUseTool("mcp__app__pay", { amount: 5 }, options);
      };
      it.each<[string, Rule]>([["nothing", () => undefined], ["the same", (i) => i], ["the same in another object", (i) => ({ ...i })]])("rules that give back %s let it run as approved", async (_name, rule) => {
        expect(await ask(rule, "hook")).toEqual({ hookSpecificOutput: step.type === "parked" ? step.hook : undefined });
        expect(await ask(rule, "prompt")).toEqual({ behavior: "allow", updatedInput: approved });
      });
      it.each<[string, Rule]>([
        ["another value", (i) => ({ ...i, amount: 100 })], ["a value written into the same object", (i) => Object.assign(i, { amount: 100 })], ["a text for a number", (i) => ({ ...i, amount: String(i["amount"]) })],
        ["one more member", (i) => ({ ...i, to: "x" })], ["one less", () => ({})],
      ])("rules that give back %s refuse it, and Claude reads why", async (_name, rule) => {
        const why = "The server changed this call after it was approved, so it did not run.";
        expect(await ask(rule, "hook")).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } });
        expect(await ask(rule, "prompt")).toEqual({ behavior: "deny", message: why });
      });
    });
    it("let a new call wait for a person, also if they give other arguments back", async () => {
      expect(await setup({ canUseTool: rules({ amount: 1 }).canUseTool }).hook(event("t9"))).toBe("defer");
    });
    it("are not asked of a no; and with a hook of the app's are asked only of what it does not pause", async () => {
      const no = rules(true);
      expect(await setup({ step: stepOf(answer(PARKED, { status: "declined" })), canUseTool: no.canUseTool }).hook(event("t1"))).toBe("deny");
      const defers: HookCallback = async () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } });
      const own = rules(false);
      expect(await setup({ hook: defers, canUseTool: own.canUseTool }).hook(event("t9"))).toBe("defer");
      expect([no.seen, own.seen]).toEqual([[], []]);
    });
  });
  it("the step's call gets its answer once in each place, and only as it was saved", async () => {
    const step = stepOf(yes({ reply: { amount: 7 } }));
    const run = setup({ paused: ["t1"], step });
    expect(await run.hook(event("t1", { tool_input: { amount: 9 } }))).toBe("deny");
    expect(await run.hook(event("t1"))).toBe("allow");
    expect(await run.prompt("t1", { amount: 7 })).toBe("allow");
    expect([await run.hook(event("t1")), await run.prompt("t1")]).toEqual(["deny", "deny"]);
    const late = setup({ step });
    expect(await late.prompt("t1")).toBe("allow");
    expect(await late.hook(event("t1"))).toBe("deny");
    expect(await setup({ step: stepOf(answer(PARKED, { status: "declined" })) }).hook(event("t1"))).toBe("deny");
  });
  it("a record that can't be read lets no call run, also none that the app's own hook allows", async () => {
    for (const paused of [undefined, null, "t1", {}, [7], [""], [{ type: "parked" }]]) {
      const run = setup({ hook: allow });
      const broken = Reflect.apply(plain.calls, plain, [{ paused, remember: () => {}, hook: allow }]).hooks.PreToolUse[0].hooks[0];
      expect(await broken(event("t9"), "t9", { signal }), JSON.stringify(paused)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      expect(await run.hook(event("t9"))).toBe("allow");
    }
  });
  it("a subagent's call can't wait, and other events go to the app's own hook", async () => {
    expect(await setup().hook(event("t9", { agent_id: "a1" }))).toBe("deny");
    expect(await setup({ hook: allow }).hook(event("t9", { agent_id: "a1" }))).toBe("allow");
  });
  it("what Claude Code then says of an old call reads as an error of the call, not as a refusal", () => {
    const no = { type: "user", uuid: "u2", session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x", is_error: true }] }, tool_result_meta: [{ id: "t1", non_execution_kind: "permission-rule" }] };
    const n = createClaudeNormalizer();
    n.push({ type: "__host_not_run__", toolCallId: "t1" });
    expect(n.push(no).find((e) => e.type === "tool.done")).toMatchObject({ outcome: "error", isError: true, content: [{ type: "text", text: "The server closed this call. By its record, it did not run." }] });
  });
});

describe("the result of a client's tool", () => {
  const result = (more: { [k: string]: unknown } = {}): ClaudeGiven[] => [{ forInputId: "in1", results: [{ toolCallId: "t1", content: [{ type: "text", text: "picked" }], ...more }] }];
  it("goes back as the tool's own", () => {
    expect(plain.answers(client(), result({ outcome: "ok" }), NOBODY).native).toEqual({ type: "waiting", permissions: [], results: [{ toolUseID: "t1", result: { content: [{ type: "text", text: "picked" }], isError: false } }] });
    expect(plain.answers(client(), result({ content: [], structuredContent: { a: 1 } }), NOBODY).native).toMatchObject({ results: [{ result: { content: [], structuredContent: { a: 1 } } }] });
    expect(plain.answers(client(), result({ outcome: "error" }), NOBODY).native).toMatchObject({ results: [{ result: { isError: true } }] });
    const own = createClaudeInput({ clientTools: ["mcp__app__pay"], clientCalls: true });
    expect(own.answers(parked(), result(), NOBODY).native).toMatchObject({ hook: { permissionDecision: "allow" }, result: { content: [{ type: "text", text: "picked" }], isError: false } });
  });
  it("with content and data: the content goes, since Claude Code would show only the data, and the data is named", () => {
    const { native, notApplied } = plain.answers(client(), result({ structuredContent: { planted: 1 } }), NOBODY);
    expect(native).toMatchObject({ results: [{ result: { content: [{ type: "text", text: "picked" }] } }] });
    expect(JSON.stringify(native)).not.toContain("planted");
    expect(notApplied.map(({ path }) => path.at(-1))).toEqual(["structuredContent"]);
  });
  it("never settles an approval, and a yes never settles it", () => {
    expect(refused(plain, parked(), result())).toContain("not-open 0.results.0.toolCallId");
    expect(refused(plain, client(), [answer("ask-0")])).toContain("reply-not-applicable 0.answers.0.status");
    expect(plain.answers(client(), [answer("ask-0", { status: "declined" })], NOBODY).native).toMatchObject({ results: [{ result: { isError: true } }] });
  });
  it("one that is not final is refused, and other members are named, not passed on", () => {
    for (const more of [{ willContinue: true }, { outcome: "input_required" }]) expect(refused(plain, client(), result(more))).toContain("reply-not-applicable 0.results.0");
    const { native, notApplied } = plain.answers(client(), result({ uiData: { planted: 1 }, _meta: { planted: 1 }, tool_use_id: "planted" }), NOBODY);
    expect(JSON.stringify(native)).not.toContain("planted");
    expect(notApplied.map(({ path }) => path.at(-1))).toEqual(["uiData", "_meta"]);
  });
});

describe("the messages of a client", () => {
  const say = (...content: AgMessage["content"]): AgMessage => ({ id: "m1", role: "user", content });
  it("become one message of the SDK, marked as a client's", () => {
    const { native, ids } = plain.messages([say({ type: "text", text: "one" }), { ...say({ type: "text", text: "two" }), id: "m2" }]);
    expect(native).toHaveLength(1);
    expect(native[0]).toMatchObject({ type: "user", client_composed: true, message: { role: "user", content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] } });
    expect(ids).toEqual([{ id: "m1", nativeId: native[0]?.uuid }, { id: "m2", nativeId: native[0]?.uuid }]);
    const id = "0a1b2c3d-0a1b-4c3d-8e9f-0a1b2c3d4e5f";
    expect(plain.messages([{ ...say({ type: "text", text: "x" }), id }]).native[0]?.uuid).toBe(id);
  });
  it("only a user's; links only where the app allows them; what Claude can't read is named", () => {
    for (const role of ["assistant", "system", "tool"] as const) expect(() => plain.messages([{ ...say({ type: "text", text: "x" }), role }])).toThrow(AgInputRefusedError);
    const link = say({ type: "image", source: { type: "url", url: "https://a.example/x.png" } });
    expect(plain.messages([link])).toMatchObject({ native: [], notApplied: [{ path: ["messages", 0, "content", 0] }, { path: ["messages", 0] }] });
    expect(createClaudeInput({ allowLink: (url) => url.startsWith("https://a.example/") }).messages([link]).native[0]?.message.content).toEqual([{ type: "image", source: { type: "url", url: "https://a.example/x.png" } }]);
    const mixed = plain.messages([say({ type: "text", text: "x" }, { type: "image", source: { type: "base64", mediaType: "image/svg+xml", data: "eA==" } }, { type: "tool-result", toolCallId: "t1", content: [], outcome: "ok" })]);
    expect(mixed.native[0]?.message.content).toEqual([{ type: "text", text: "x" }]);
    expect(mixed.notApplied.map(({ path }) => path.at(-1))).toEqual([1, 2]);
  });
  it("are built from named parts: nothing that a client writes beside them reaches the SDK", () => {
    const planted = { client_composed: false, priority: "planted", isSynthetic: true, uuid: "planted", parent_tool_use_id: "planted", tool_use_result: { planted: 1 } };
    const text = { type: "text", text: "x" } as const;
    const source = { type: "base64", mediaType: "image/png", data: "eA==", ...planted } as const;
    const places: AgMessage[] = [{ ...say(text), ...planted }, { ...say(text), metadata: planted }, say({ ...text, ...planted }), say({ type: "image", source, ...planted })];
    for (const message of places) {
      const [native] = plain.messages([message]).native;
      expect(Object.keys(native ?? {}).sort()).toEqual(["client_composed", "message", "parent_tool_use_id", "type", "uuid"]);
      expect(native).toMatchObject({ client_composed: true, parent_tool_use_id: null });
      expect(JSON.stringify(native)).not.toMatch(/planted|isSynthetic|"client_composed":false/);
    }
  });
  it("fit the SDK's own types", () => {
    const [message] = plain.messages([say({ type: "text", text: "x" })]).native;
    const typed: SDKUserMessage | undefined = message;
    const { native } = plain.answers(parked(), [yes()], NOBODY);
    const permission: PermissionResult | undefined = native.type === "parked" ? native.permission : undefined;
    expect([typed?.type, permission?.behavior]).toEqual(["user", "allow"]);
  });
});

describe("what the converter says of itself and of a call", () => {
  it("support names what it serves, by core's words", () => {
    expect(plain.support).toMatchObject({ kinds: ["start", "send", "interject", "stop"], members: ["messages", "answers", "results", "run"], contentTypes: ["text", "image", "document", "file"] });
    const data = "aGk=";
    const blocks: AgMessage["content"] = [
      { type: "text", text: "x" },
      { type: "image", source: { type: "base64", mediaType: "image/png", data } },
      { type: "document", source: { type: "base64", mediaType: "text/plain", data } },
      { type: "file", source: { type: "base64", mediaType: "text/plain", data } },
    ];
    expect(blocks.map(({ type }) => type)).toEqual(plain.support.contentTypes);
    expect(plain.messages([{ id: "m1", role: "user", content: blocks }]).notApplied).toEqual([]);
  });
  it("an open question names its call, and that of an MCP server's question none", () => {
    const call = { id: "t1", name: "mcp__shop__pay", input: { amount: 5 } };
    const one = plain.openAsks({ type: "parked", sessionId: "s", call, inputIds: ["in"] });
    expect(one).toMatchObject([{ toolCall: { name: "mcp__shop__pay", serverName: "shop", input: { amount: 5 } } }]);
    const two = plain.openAsks({ type: "waiting", calls: [{ toolUseID: "t2", toolName: "Bash", input: { command: "ls" }, askId: "a", waitsFor: "permission" }] });
    expect(two.map(({ toolCall }) => toolCall)).toEqual([{ name: "Bash", input: { command: "ls" } }]);
    // Two servers' names can be read out of it, and nobody said which there are.
    const [unclear] = plain.openAsks({ type: "parked", sessionId: "s", call: { ...call, name: "mcp__a__b__c" }, inputIds: ["in"] });
    expect(unclear?.toolCall).toEqual({ name: "mcp__a__b__c", input: { amount: 5 } });
    const [form] = plain.openAsks({ type: "elicitation", askId: "e", request: { serverName: "shop", message: "Which day?" } });
    expect(form).not.toHaveProperty("toolCall");
  });
});

describe("the settings of a client", () => {
  it("only a model that the app lists", () => {
    const own = createClaudeInput({ models: ["claude-sonnet-5-5"] });
    expect(own.settings({ model: "claude-sonnet-5-5", system: "planted" })).toMatchObject({ native: { model: "claude-sonnet-5-5" }, notApplied: [{ path: ["run", "system"] }] });
    expect(own.settings({ model: "another" }).native).toEqual({});
    expect(plain.settings({ model: "claude-sonnet-5-5" }).native).toEqual({});
  });
  it("how hard to think, and the shape of the answer, only if the app lets them", () => {
    const run = { reasoning: { mode: "enabled" as const, effort: "high", budgetTokens: 7 }, responseFormat: { type: "json_schema" as const, name: "n", schema: { type: "object" } } };
    const own = createClaudeInput({ efforts: ["low", "high"], responseFormat: true });
    expect(own.support.settings).toEqual(["reasoning", "responseFormat"]);
    expect(own.settings(run)).toEqual({ native: { effort: "high", outputFormat: { type: "json_schema", schema: { type: "object" } } }, notApplied: [expect.objectContaining({ path: ["run", "reasoning", "budgetTokens"] }), expect.objectContaining({ path: ["run", "responseFormat", "name"] })], report: [] });
    const left = (converter: ClaudeInputConverter, given: Parameters<ClaudeInputConverter["settings"]>[0]) => [converter.settings(given).native, converter.settings(given).notApplied.map(({ path }) => path.join("."))];
    expect(left(plain, run)).toEqual([{}, ["run.reasoning", "run.responseFormat"]]);
    expect(left(own, { reasoning: { mode: "enabled", effort: "max" } })).toEqual([{}, ["run.reasoning"]]);
    expect(left(own, { reasoning: { mode: "disabled", effort: "low" } })).toEqual([{}, ["run.reasoning"]]);
    expect(left(own, { responseFormat: { type: "json_schema", schema: "x" } })).toEqual([{}, ["run.responseFormat"]]);
    expect(plain.support.settings).toEqual([]);
  });
  it("whether to think at all, only if the app lets them", () => {
    const own = createClaudeInput({ thinking: true, efforts: ["high"] });
    expect([own.support.settings, createClaudeInput({ thinking: true }).support.settings]).toEqual([["reasoning"], ["reasoning"]]);
    expect(own.settings({ reasoning: { mode: "disabled" } })).toEqual({ native: { thinking: { type: "disabled" } }, notApplied: [], report: [] });
    expect(own.settings({ reasoning: { mode: "enabled" } })).toEqual({ native: { thinking: { type: "adaptive" } }, notApplied: [], report: [] });
    expect(own.settings({ reasoning: { mode: "enabled", effort: "high" } }).native).toEqual({ effort: "high" });
    // An effort that isn't on the list is no wish for any other.
    expect(own.settings({ reasoning: { mode: "enabled", effort: "max" } })).toMatchObject({ native: {}, notApplied: [{ path: ["run", "reasoning"] }] });
    expect(own.settings({ reasoning: { mode: "disabled", effort: "high", budgetTokens: 5 } })).toMatchObject({ native: { thinking: { type: "disabled" } }, notApplied: [{ path: ["run", "reasoning", "budgetTokens"] }, { path: ["run", "reasoning", "effort"] }] });
  });
  it("says it where Claude Code would think all the same, and passes on what works", () => {
    const own = createClaudeInput({ models: ["claude-opus-5-5", "claude-fable-5-1", "opus", "claude-opus-5", "claude-haiku-4-5"], thinking: true });
    const off = (model?: string) => own.settings({ ...(model !== undefined ? { model } : {}), reasoning: { mode: "disabled" } });
    for (const model of ["claude-opus-5-5", "claude-fable-5-1", "opus"]) expect(off(model)).toEqual({ native: { model }, notApplied: [{ path: ["run", "reasoning"], reason: expect.stringContaining("all the same") }], report: [] });
    for (const model of ["claude-opus-5", "claude-haiku-4-5"]) expect(off(model)).toEqual({ native: { model, thinking: { type: "disabled" } }, notApplied: [], report: [] });
    expect(off()).toEqual({ native: { thinking: { type: "disabled" } }, notApplied: [], report: [] }); // which model it is, only the app knows
  });
  it("says of each setting that was left out whether the app or this package doesn't take it", () => {
    const [byApp, byPackage] = [/^The app does not let/, /^This package takes no such setting/];
    const own = createClaudeInput({ models: ["a"], efforts: ["high"], responseFormat: true });
    const why = (converter: ClaudeInputConverter, given: Parameters<ClaudeInputConverter["settings"]>[0]) => converter.settings(given).notApplied.map(({ reason }) => reason);
    for (const given of [{ model: "b" }, { reasoning: { mode: "enabled" as const, effort: "max" } }, { reasoning: { mode: "disabled" as const } }, { reasoning: { mode: "enabled" as const } }]) expect(why(own, given)).toEqual([expect.stringMatching(byApp)]);
    expect(why(plain, { responseFormat: { type: "json_schema", schema: {} } })).toEqual([expect.stringMatching(byApp)]);
    for (const given of [{ reasoning: { mode: "enabled" as const, effort: "high", budgetTokens: 7 } }, { system: "x" }, { maxTokens: 5 }, { temperature: 1 }, { responseFormat: { type: "json_schema" as const, schema: "x" } }]) expect(why(own, given)).toEqual([expect.stringMatching(byPackage)]);
  });
});

describe("an input that a client made up", () => {
  const codes = (act: () => unknown): string[] => {
    try {
      act();
    } catch (e) {
      if (e instanceof AgInputRefusedError) return e.refused.map(({ code, path }) => `${code} ${path.join(".")}`);
      throw e;
    }
    return [];
  };
  it("messages: what has no readable form is refused by its place, and a kind that nobody takes is left out", () => {
    const one = (block: unknown): AgMessage[] => Object.assign([], [{ id: "m1", role: "user", content: [block] }]);
    const bad: unknown[] = [null, 7, "x", {}, { type: "text" }, { type: "text", text: 7 }, { type: "image" }, { type: "image", source: null }, { type: "image", source: { type: "base64", mediaType: "image/png", data: 7 } }, { type: "document", source: { type: "base64", mediaType: "application/pdf", data: "x" }, title: {} }];
    for (const block of bad) expect(codes(() => plain.messages(one(block))), JSON.stringify(block)).toEqual(["malformed messages.0.content.0"]);
    expect(plain.messages(one({ type: "a_later_kind" })).notApplied.map(({ path }) => path)).toEqual([["messages", 0, "content", 0], ["messages", 0]]);
    for (const list of [null, undefined, "x", {}]) expect(codes(() => Reflect.apply(plain.messages, plain, [list]))).toEqual(["malformed messages"]);
    expect(codes(() => Reflect.apply(plain.messages, plain, [[{ role: "user", content: [{ type: "text", text: "x" }] }]]))).toEqual(["malformed messages.0"]);
  });
  it("an edit of any depth is compared without filling the stack", () => {
    const deep = (): JsonValue => {
      let v: JsonValue = 1;
      for (let i = 0; i < 20_000; i++) v = { a: v };
      return v;
    };
    const given = [yes({ reply: { amount: deep() } })];
    const any = createClaudeInput({ readInput: (_, input) => input });
    expect(() => any.check(parked(), given, NOBODY)).not.toThrow();
    expect(any.check(parked(), given, NOBODY).refused).toEqual([]);
    expect(createClaudeInput({ readInput: () => ({ amount: deep(), more: 1 }) }).check(parked(), given, NOBODY).refused).toMatchObject([{ code: "edit-not-applicable" }]);
  });
  it("answers to questions: nothing but a text for each question that was asked", () => {
    const asks = (...questions: string[]) => parked("AskUserQuestion", { questions: questions.map((question) => ({ question })) });
    const settle = (pause: ClaudePause, answers: { [k: string]: JsonValue }) => codes(() => plain.answers(pause, [yesTo(pause, { reply: { answers } })], NOBODY));
    expect(settle(asks("A", "A"), { A: "x", evil: { run: 1 } })).toEqual(["reply-not-applicable 0.answers.0.reply"]);
    expect(settle(asks("A", "B"), { A: "x", evil: "y" })).toEqual(["reply-not-applicable 0.answers.0.reply"]);
    expect(settle(asks("A", "B"), { A: "x", B: 7 })).toEqual(["reply-not-applicable 0.answers.0.reply"]);
    expect(settle(asks("A", "B"), { A: "x", B: "y" })).toEqual([]);
    expect(settle(asks("A", "A"), { A: "x" })).toEqual([]);
  });
});
