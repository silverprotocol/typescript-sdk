// One client for all five packages: it knows only AgJSON's events and answers, never a framework's name.
import { createClaudeInput, createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { type AgEvent, reduce } from "@silverprotocol/core";
import { createAdkInput, createAdkNormalizer } from "@silverprotocol/google-adk";
import { createOpenaiInput, createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiInput, createPiNormalizer } from "@silverprotocol/pi";
import { createVercelInput, createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { describe, expect, it } from "vitest";
import { NATIVES } from "./grant-modes.natives.js";

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const MODES = [{ id: "once", label: "This time" }, { id: "always", label: "Always for this tool", description: "Pays without asking." }];
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const makers: Raw = {
  claude: [createClaudeNormalizer, createClaudeInput], openai: [createOpenaiNormalizer, createOpenaiInput], adk: [createAdkNormalizer, createAdkInput],
  vercel: [createVercelNormalizer, createVercelInput], pi: [createPiNormalizer, createPiInput],
};

describe.each(Object.keys(makers))("approve and remember: %s", (name) => {
  const [normalizer, converter] = makers[name] as [(options: Raw) => Raw, (options: Raw) => Raw];
  /** The run up to its pause, and what a client has of it after a reload. */
  const paused = (grantModes: unknown): { live: Raw[]; asks: Raw[]; pause: unknown; asked: unknown[][] } => {
    const asked: unknown[][] = [];
    const n = normalizer({ invokeId: "i1", hostCompletion: true, ...(grantModes === undefined ? {} : { grantModes: typeof grantModes === "function" ? (...args: unknown[]) => (asked.push(args), (grantModes as (...a: unknown[]) => unknown)(...args)) : grantModes }) });
    const { events, pause } = NATIVES[name]!;
    const live = copy([...events.flatMap((one: unknown) => n["push"](one)), ...n["push"]({ type: "__host_complete__" }), ...n["flush"]()]) as Raw[];
    const asks = reduce(live as unknown as AgEvent[]).result.turns.flatMap(({ outcome }) => (outcome?.type === "paused" ? outcome.asks : [])) as Raw[];
    return { live, asks, pause: pause(), asked };
  };
  // The client's input names the input whose run paused, and the server saved that id with the pause.
  const SAVED = { started: [], inputIds: ["in1"] };
  const answer = (askId: string, more: Raw): Raw[] => [{ forInputId: "in1", answers: [{ askId, ...more }] }];
  const check = (options: Raw, pause: unknown, given: Raw[], asks?: Raw[]): Raw => converter(options)["check"](pause, given, { ...SAVED, ...(asks === undefined ? {} : { asks }) });
  const refused = (result: Raw): string[] => result["refused"].map((one: Raw) => one["code"]);
  const ON = { grantModes: true };

  it("the client sees the modes live and after a reload, and the app was asked once", () => {
    const { live, asks, asked } = paused(() => MODES);
    expect(live.filter((e) => e["type"] === "hitl.ask").map((e) => e["grantModes"])).toEqual([MODES]);
    expect(asks.map((ask) => ask["grantModes"])).toEqual([MODES]);
    expect(asked).toHaveLength(1);
    expect(typeof asked[0]![0]).toBe("string");
  });
  it.each(["once", "always"])("`%s`: the app gets the mode as the person saw it, with the call it was given for", (id) => {
    const { asks, pause } = paused(() => MODES);
    const [ask] = asks;
    const given = answer(ask!["askId"], { status: "resolved", grantModeId: id });
    expect(refused(check(ON, pause, given, asks))).toEqual([]);
    const result = converter(ON)["answers"](pause, given, { ...SAVED, asks });
    expect(result["granted"]).toMatchObject([{ askId: ask!["askId"], toolCallId: ask!["toolCallId"], mode: MODES.find((mode) => mode.id === id) }]);
    expect(JSON.stringify(result["notApplied"])).not.toContain("grantModeId");
  });
  it("a mode that nobody offered, and a yes that names none, are refused", () => {
    const { asks, pause } = paused(() => MODES);
    const askId = asks[0]!["askId"] as string;
    expect(refused(check(ON, pause, answer(askId, { status: "resolved", grantModeId: "forever" }), asks))).toEqual(["malformed"]);
    expect(refused(check(ON, pause, answer(askId, { status: "resolved" }), asks))).toEqual(["malformed"]);
  });
  it("a forgotten stored ask refuses the yes and never the no", () => {
    const { asks, pause } = paused(() => MODES);
    const askId = asks[0]!["askId"] as string;
    expect(refused(check(ON, pause, answer(askId, { status: "resolved" })))).toEqual(["malformed"]);
    expect(refused(check(ON, pause, answer(askId, { status: "resolved", grantModeId: "always" })))).toEqual(["malformed"]);
    expect(refused(check(ON, pause, answer(askId, { status: "declined" })))).toEqual([]);
    expect(converter(ON)["answers"](pause, answer(askId, { status: "declined" }), { ...SAVED })["granted"] ?? []).toEqual([]);
  });
  it("an old ask lends its modes to no new question, and two that differ count for none", () => {
    const { asks, pause } = paused(() => MODES);
    const [ask] = asks as [Raw];
    const always = answer(ask["askId"], { status: "resolved", grantModeId: "always" });
    expect(refused(check(ON, pause, always, [{ ...ask, toolCallId: "another-call" }]))).toEqual(["malformed"]);
    const differs = { ...ask, grantModes: [{ id: "always", label: "Always, for everything" }] };
    expect(check(ON, pause, always, [ask, differs])["refused"]).not.toEqual([]);
    expect(refused(check(ON, pause, always, [ask, copy(ask)]))).toEqual([]);
  });
  it("without modes for this tool a plain yes goes through, and without the switch all is as before", () => {
    const { asks, pause, live } = paused(() => undefined);
    const yes = answer(asks[0]!["askId"], { status: "resolved" });
    expect(JSON.stringify(live)).not.toContain("grantModes");
    expect(refused(check(ON, pause, yes, asks))).toEqual([]);
    expect(refused(check({}, pause, yes))).toEqual([]);
    expect(live).toEqual(paused(undefined).live);
  });
  it.each([
    ["throws", () => { throw new Error("app"); }], ["gives a promise that fails", () => Promise.reject(new Error("app"))], ["gives no list", () => "always"],
    ["names one id twice", () => [MODES[0], MODES[0]]], ["leaves out a label", () => [{ id: "once" }]],
  ])("a function that %s costs the ask its modes and nothing else", (_what, wrong) => {
    const { live, asked } = paused(wrong);
    expect(asked).toHaveLength(1);
    expect(live).toEqual(paused(undefined).live);
  });
  it("stored questions without the switch are refused, and the reason names the switch", () => {
    const { asks, pause } = paused(() => MODES);
    const result = check({}, pause, answer(asks[0]!["askId"], { status: "resolved" }), asks);
    expect(result["refused"]).toMatchObject([{ path: ["host", "asks"], code: "malformed", reason: expect.stringContaining("grantModes") }]);
  });
  it("a refusal for a forgotten stored question says what to give, and nothing of the input", () => {
    const { asks, pause } = paused(() => MODES);
    const [refusal] = check(ON, pause, answer(asks[0]!["askId"], { status: "resolved", grantModeId: "PLANTED" }))["refused"];
    expect(refusal["reason"]).toContain("host.asks");
    expect(JSON.stringify(refusal)).not.toContain("PLANTED");
  });
  it("`granted` names the tool as the app's function was asked, its server included", () => {
    const { asks, pause, asked } = paused(() => MODES);
    const { granted } = converter(ON)["answers"](pause, answer(asks[0]!["askId"], { status: "resolved", grantModeId: "always" }), { ...SAVED, asks });
    expect([granted[0].toolName, granted[0].serverName]).toEqual([asked[0]![0], asked[0]![1]]);
  });
  it("an empty list is a plain approval", () => {
    expect(paused(() => []).live).toEqual(paused(undefined).live);
  });
  it("the function given to the converter, and a misspelt name, are refused when it is made", () => {
    expect(() => converter({ grantModes: () => MODES })).toThrow(/grantModes/);
    expect(() => converter({ grantMode: true })).toThrow(/grantModes/);
    expect(() => normalizer({ grantModes: true })).toThrow(/grantModes/);
  });
});
