// The ways to say yes that an app offers, and the questions of an MCP server: what a client gets, and what its answer becomes.
import { approvalAskId, AgEvent, type AgGrantMode, type AgHitlAnswer, AgInputRefusedError, type AgPausedAsk, HOST_ASK, type JsonValue, NOT_ALL_SHOWN, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudeInputConverter, type ClaudePause, type ClaudeStep, createClaudeInput, createClaudeNormalizer } from "./index.js";

/** The id of the question for the parked call. */
const PARKED = approvalAskId("t1", { pause: "s1", toolName: "mcp__app__pay", arguments: { amount: 5 } });
const NOBODY = { started: [] };
const MODES: AgGrantMode[] = [{ id: "once", label: "Once" }, { id: "always", label: "Always" }];
const settle = (converter: ClaudeInputConverter, pause: ClaudePause, answer: Partial<AgHitlAnswer> & { askId: string }): ClaudeStep => converter.answers(pause, [{ forInputId: "in1", answers: [{ status: "resolved", ...answer }] }], NOBODY).native;
const parked = (name = "mcp__app__pay"): ClaudePause => ({ type: "parked", sessionId: "s1", call: { id: "t1", name, input: { amount: 5 } }, inputIds: ["in1"] });
const waiting = (more: Partial<Extract<ClaudePause, { type: "waiting" }>["calls"][number]> = {}): ClaudePause => ({ type: "waiting", calls: [{ toolUseID: "t1", toolName: "mcp__app__pay", input: { amount: 5 }, askId: "a1", waitsFor: "permission", ...more }] });

describe("approve and remember", () => {
  const own = createClaudeInput({ grantModes: true });
  const base = { uuid: "u", session_id: "s1" };
  const usage = { input_tokens: 1, output_tokens: 1 };
  const opening = (...names: string[]) => ({ type: "system", subtype: "init", ...base, mcp_servers: names.map((name) => ({ name, status: "connected" })), tools: [], model: "m", permissionMode: "default", cwd: "/" });
  const result = (name = "mcp__app__pay") => ({ type: "result", ...base, subtype: "success", is_error: false, num_turns: 1, result: "", stop_reason: "tool_deferred", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], deferred_tool_use: { id: "t1", name, input: { amount: 5 } } });
  const stored = (askId: string, more: Partial<AgPausedAsk> = {}): AgPausedAsk[] => [{ askId, kind: "approval", toolCallId: "t1", grantModes: MODES, ...more }];
  const choose = (converter: ClaudeInputConverter, pause: ClaudePause, askId: string, grantModeId: string | undefined, asks: AgPausedAsk[]) => converter.answers(pause, [{ forInputId: "in1", answers: [{ askId, status: "resolved", ...(grantModeId !== undefined ? { grantModeId } : {}) }] }], { started: [], asks });

  const says = (input: JsonValue = { amount: 5 }, name = "mcp__app__pay") => ({ type: "assistant", ...base, parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id: "t1", name, input }], stop_reason: null, usage } });
  it("the app's function gets the tool and its server", () => {
    const asked: unknown[] = [];
    const n = createClaudeNormalizer({ grantModes: (...given) => (asked.push(given), MODES) });
    const evs = [opening("app"), says(), result()].flatMap((f) => n.push(f));
    expect(asked).toEqual([["mcp__app__pay", "app"]]);
    expect(evs.find((e) => e.type === "hitl.ask")).toMatchObject({ askId: PARKED, grantModes: MODES });
    expect(evs.at(-1)).toMatchObject({ outcome: { asks: [{ askId: PARKED, grantModes: MODES }] } });
    const two = createClaudeNormalizer({ grantModes: (...given) => (asked.push(given), undefined) });
    for (const f of [opening("a__b"), says({ amount: 5 }, "mcp__a__b__c"), result("mcp__a__b__c")]) two.push(f);
    expect(asked.at(-1)).toEqual(["mcp__a__b__c", "a__b"]);
  });
  describe("a question that says that not all can be shown takes a plain yes or a no", () => {
    const deep = (): JsonValue => Array.from({ length: 2000 }).reduce<JsonValue>((inner) => [inner], 1);
    const report = (more: { [k: string]: JsonValue }, ask: { [k: string]: JsonValue } = {}) => ({ type: HOST_ASK, toolName: "mcp__app__pay", ask: { askId: "a1", kind: "approval", toolCallId: "t1", message: "Pay?", duringRun: true, ...ask }, ...more });
    const ends = { ...result(), stop_reason: "end_turn", deferred_tool_use: undefined };
    const own = { grantModes: MODES.map((mode) => ({ ...mode })) };
    const saved = (input: JsonValue) => ({ ...result(), deferred_tool_use: { id: "t1", name: "mcp__app__pay", input } });
    const asks = (frames: readonly unknown[], isOn: boolean) => {
      const n = createClaudeNormalizer(isOn ? { grantModes: () => MODES } : {});
      const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
      const live = evs.flatMap((e) => (e.type === "hitl.ask" ? [e] : []));
      const fold = new Reducer();
      for (const e of evs) fold.push(e);
      const paused = fold.result().turns.flatMap((turn) => turn.asks ?? []);
      expect([live.length, paused.length]).toEqual([1, 1]);
      return [...live, ...paused];
    };
    it.each<[string, unknown[], boolean]>([
      ["the saved arguments differ from the card", [says(), saved({ amount: 500 })], false],
      ["this run has no card", [result()], false],
      ["the arguments can't be shown", [says({ amount: deep() }), saved({ amount: deep() })], false],
      ["the app reports other arguments", [says(), report({ input: { amount: 500 } }), ends], false],
      ["the app reports them with modes of its own", [says(), report({ input: { amount: 500 } }, own), ends], true],
      ["the app reports them before the card was read", [report({ input: { amount: 5 } }), says(), ends], false],
    ])("%s", (_, frames, hasOwn) => {
      for (const isOn of hasOwn ? [true, false] : [true]) for (const ask of asks(frames, isOn)) {
        expect(String(ask.message).endsWith(NOT_ALL_SHOWN)).toBe(true);
        expect(ask).not.toHaveProperty("grantModes");
      }
    });
    it.each<[string, unknown[]]>([["a paused call", [says(), result()]], ["a reported question", [says(), report({ input: { amount: 5 } }), ends]], ["one without arguments", [says(), report({}), ends]], ["one with modes of its own", [says(), report({ input: { amount: 5 } }, own), ends]]])("any other keeps its modes: %s", (_, frames) => {
      for (const ask of asks(frames, true)) expect(ask.grantModes).toEqual(MODES);
    });
  });
  it("a yes gives the mode that the person was offered, for a paused call and for one that waits", () => {
    const paused = choose(own, parked(), PARKED, "always", stored(PARKED));
    expect(paused.granted).toEqual([{ key: 's1/["in1"]/t1', askId: PARKED, toolName: "mcp__app__pay", serverName: "app", toolCallId: "t1", mode: MODES[1] }]);
    expect(choose(own, waiting(), "a1", "once", stored("a1")).granted).toMatchObject([{ askId: "a1", mode: MODES[0] }]);
    // The package itself remembers nothing, and tells Claude Code of no rule.
    expect(JSON.stringify(paused.native)).not.toMatch(/always|updatedPermissions|grantMode/);
  });
  it("names no server where the tool's name can be read in two ways, unless the app lists its servers", () => {
    const idOf = (toolName: string) => approvalAskId("t1", { pause: "s1", toolName, arguments: { amount: 5 } });
    const server = (setup: { mcpServers?: string[] }, name: string) => choose(createClaudeInput({ grantModes: true, ...setup }), parked(name), idOf(name), "once", stored(idOf(name))).granted?.[0]?.serverName;
    expect(server({}, "mcp__a__b__c")).toBeUndefined();
    expect(server({ mcpServers: ["a__b"] }, "mcp__a__b__c")).toBe("a__b");
    expect(server({ mcpServers: ["my shop"] }, "mcp__my_shop__pay")).toBe("my shop");
    expect(server({}, "Bash")).toBeUndefined();
  });
  it("refuses a yes without its stored question, without a mode, or with one that was not offered", () => {
    const wrong: [string | undefined, AgPausedAsk[]][] = [["always", []], [undefined, stored(PARKED)], ["forever", stored(PARKED)], ["always", stored(PARKED, { toolCallId: "t2" })]];
    for (const [mode, asks] of wrong) expect(() => choose(own, parked(), PARKED, mode, asks)).toThrow(AgInputRefusedError);
    expect(() => settle(createClaudeInput(), parked(), { askId: PARKED, grantModeId: "once" })).toThrow(AgInputRefusedError);
    expect(settle(own, parked(), { askId: PARKED, status: "declined" })).toMatchObject({ hook: { permissionDecision: "deny" } });
  });
  it("checks an answer against the one form of the question that the app hands over, and takes no yes with two", () => {
    const [first] = stored(PARKED);
    if (first === undefined) throw new Error("no question");
    const { grantModes: _, ...plain } = first;
    const again: AgPausedAsk = { ...plain, message: NOT_ALL_SHOWN };
    const isTaken = (asks: AgPausedAsk[], mode?: string) => {
      try {
        return choose(own, parked(), PARKED, mode, asks).native.type === "parked";
      } catch (error) {
        expect(error).toBeInstanceOf(AgInputRefusedError);
        return false;
      }
    };
    const yeses = [undefined, "once", "always"];
    expect(yeses.map((mode) => isTaken([first], mode))).toEqual([false, true, true]);
    expect(yeses.map((mode) => isTaken([again], mode))).toEqual([true, false, false]);
    for (const both of [[first, again], [again, first]]) {
      expect(yeses.map((mode) => isTaken(both, mode))).toEqual([false, false, false]);
      const no = own.answers(parked(), [{ forInputId: "in1", answers: [{ askId: PARKED, status: "declined" }] }], { started: [], asks: both });
      expect(no.native).toMatchObject({ hook: { permissionDecision: "deny" } });
    }
  });
  it("a question of Claude Code has no modes, and is a form also while the run waits", () => {
    const input = { questions: [{ question: "Size?", options: [{ label: "S" }] }] };
    const pause = waiting({ toolName: "AskUserQuestion", input });
    expect(own.openAsks(pause)[0]?.ask).toEqual({ askId: "a1", kind: "form", toolCallId: "t1", duringRun: true, schema: { type: "object", properties: { "Size?": { anyOf: [{ const: "S" }, { type: "string", minLength: 1 }] } }, required: ["Size?"] } });
    expect(settle(own, pause, { askId: "a1", reply: { "Size?": "S" } })).toMatchObject({ permissions: [{ permission: { behavior: "allow", updatedInput: { answers: { "Size?": "S" } } } }] });
  });
});

describe("a question of an MCP server", () => {
  const converter = createClaudeInput();
  const requestedSchema = { type: "object", properties: { city: { type: "string" }, days: { type: "number" }, tags: { type: "array", items: { type: "string" } } }, required: ["city"] };
  type Asked = Extract<ClaudePause, { type: "elicitation" }>;
  const form: Asked = { type: "elicitation", askId: "a1", request: { serverName: "trips", message: "Where to?", mode: "form", requestedSchema } };
  const link: Asked = { type: "elicitation", askId: "a1", request: { serverName: "trips", message: "Sign in", mode: "url", url: "https://example.com/in", elicitationId: "e1" } };
  it("is a form with its schema, or a link", () => {
    expect(converter.openAsks(form)).toEqual([{ key: "a1", ask: { askId: "a1", kind: "form", message: "Where to?", duringRun: true, schema: requestedSchema } }]);
    expect(converter.openAsks(link)).toEqual([{ key: "a1", ask: { askId: "a1", kind: "url", message: "Sign in", duringRun: true, url: "https://example.com/in" } }]);
    for (const { ask } of [...converter.openAsks(form), ...converter.openAsks(link)]) expect(AgEvent.safeParse({ type: "hitl.ask", seq: 0, turnId: "t", ...ask }).success).toBe(true);
  });
  it("puts only an address of the web behind a link", () => {
    for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "https://", "x"]) expect(converter.openAsks({ ...link, request: { ...link.request, url } })[0]?.ask, url).toEqual({ askId: "a1", kind: "url", message: "Sign in", duringRun: true });
    expect(converter.openAsks({ ...link, request: { ...link.request, url: "HTTP://example.com" } })[0]?.ask.url).toBe("HTTP://example.com");
  });
  it("gets the filled form, a no, or a dismissal", () => {
    const reply = { city: "Turin", days: 3, tags: ["a", "b"] };
    expect(settle(converter, form, { askId: "a1", reply })).toEqual({ type: "elicitation", result: { action: "accept", content: reply } });
    expect(settle(converter, link, { askId: "a1" })).toEqual({ type: "elicitation", result: { action: "accept" } });
    for (const pause of [form, link]) {
      expect(settle(converter, pause, { askId: "a1", status: "declined", reason: "no" })).toEqual({ type: "elicitation", result: { action: "decline" } });
      expect(settle(converter, pause, { askId: "a1", status: "cancelled" })).toEqual({ type: "elicitation", result: { action: "cancel" } });
    }
  });
  it("refuses a reply that is no filled form, and an answer to another question", () => {
    const wrong: (JsonValue | undefined)[] = [undefined, null, "Turin", ["x"], {}, { days: 3 }, { city: { name: "x" } }, { city: "x", tags: [1] }, { city: null }];
    for (const reply of wrong) expect(() => settle(converter, form, { askId: "a1", ...(reply !== undefined ? { reply } : {}) }), JSON.stringify(reply)).toThrow(AgInputRefusedError);
    for (const more of [{}, { requestedSchema: { type: "object", properties: {} } }, { requestedSchema: { type: "object", properties: { note: { type: "string" } } } }]) expect(settle(converter, { type: "elicitation", askId: "a1", request: { serverName: "trips", message: "Sure?", ...more } }, { askId: "a1" })).toEqual({ type: "elicitation", result: { action: "accept", content: {} } });
    expect(() => settle(converter, form, { askId: "a2", reply: { city: "x" } })).toThrow(AgInputRefusedError);
    expect(() => converter.askAgain(form, ["a1"])).toThrow(AgInputRefusedError);
  });
});
