import { describe, expect, it } from "vitest";
import { AgInput, AgInputRefusedError, type AgGiven, type AgHostWord, type AgMessage, type AgPausedAsk } from "@silverprotocol/core";
import { createPiInput, createPiNormalizer, PI_HOST_DENIED, PI_HOST_STARTED, type PiCallOutcome, type PiInputSetup, type PiParkedCall } from "./index.js";

const call = (id: string, args: Record<string, unknown> = { to: "Bob" }) => ({ type: "toolCall" as const, id, name: "pay", arguments: args });
const reply = (...calls: ReturnType<typeof call>[]) => ({ role: "assistant", content: [{ type: "text", text: "x" }, ...calls] });
const parked = (c: ReturnType<typeof call>, ask: Partial<AgPausedAsk> = {}, more: Partial<PiParkedCall> = {}): PiParkedCall => ({ ask: { askId: `ask-${c.id}`, kind: "approval", toolCallId: c.id, ...ask }, toolCall: c, assistantMessage: reply(c), ...more });
const user = (...content: unknown[]): AgMessage => ({ id: "u1", threadId: "T", role: "user", content }) as unknown as AgMessage;
const text = (t: string) => ({ type: "text", text: t });
const yes = (id: string, more: object = {}) => ({ askId: `ask-${id}`, status: "resolved", ...more });
const no = (id: string, more: object = {}) => ({ askId: `ask-${id}`, status: "declined", ...more });
const ran = (t: string) => ({ result: { content: [text(t)], details: { d: 1 } }, isError: false, durationMs: 3 });
const fits: PiInputSetup = { editFits: (_c, args) => typeof args["to"] === "string" };

const KEY_A = '["ask-a","a"]';
const NONE: AgHostWord<PiCallOutcome> = { started: [] };

/** What `answers` throws, or undefined. `check` has to say the same about the same set. */
function refusal(pause: PiParkedCall[], given: AgGiven[], setup: PiInputSetup = {}, host: AgHostWord<PiCallOutcome> = NONE): [string, string][] | undefined {
  const c = createPiInput(setup);
  const before = JSON.stringify([pause, given]);
  const checked = c.check(pause, given, host);
  try {
    c.answers(pause, given, host);
  } catch (e) {
    expect(e).toBeInstanceOf(AgInputRefusedError);
    const { refused, missing } = e as AgInputRefusedError;
    expect(JSON.stringify([pause, given])).toBe(before);
    if (refused[0]?.code === "incomplete") expect(checked.missing).toEqual(missing);
    else expect(checked.refused).toEqual(refused);
    return refused.map((r) => [r.path.join("/"), r.code]);
  }
  expect(checked).toMatchObject({ refused: [], missing: [] });
  return undefined;
}

describe("what a sender or the app gives in a wrong form", () => {
  it("a list that is none is refused by its place, and not left out without a word", () => {
    for (const messages of ["hi", { 0: "hi" }, null, 5]) {
      expect(refusal([parked(call("a"))], [{ answers: [yes("a")], messages } as unknown as AgGiven])).toEqual([["0/messages", "malformed"]]);
      expect(() => createPiInput().messages(messages as never)).toThrow(AgInputRefusedError);
    }
  });

  it("an outcome that is none is named by its place", () => {
    const { native } = createPiInput().answers([parked(call("a")), parked(call("b"))], [{ answers: [yes("a"), yes("b")] }], NONE);
    for (const odd of [null, undefined, {}, { isError: false }, { result: null, isError: false }, { result: { content: "x" }, isError: false }, { result: { content: [] } }]) {
      for (const use of [native.prompt, native.earlier, (o: readonly PiCallOutcome[]) => native.history([], o)]) expect(() => use([ran("x"), odd as never])).toThrow("Outcome 1 is not what runToolCall gives");
    }
  });
});

describe("what the converter says that it supports", () => {
  it("are kinds and members that an input has", () => {
    const { kinds, members } = createPiInput().support;
    const whole = { messages: [user(text("a"))], answers: [{ askId: "q", status: "resolved" }], results: [{ toolCallId: "c", content: [text("r")] }], run: { temperature: 1 }, forInputId: "i0" };
    const shapes = kinds.map((kind) => AgInput.safeParse({ protocol: "agjson", version: "1.0", kind, inputId: "i1", threadId: "T", turnId: "t1", target: { type: "thread" }, intoInputId: "i0", ...whole }));
    const known = new Set(shapes.flatMap((read) => (read.success ? Object.keys(read.data) : [])));
    expect(shapes.map((read) => read.error?.issues.map(({ path }) => path.join(".")))).toEqual(kinds.map(() => undefined));
    expect(members.filter((member) => !known.has(member))).toEqual([]);
  });
});

it("a tool choice and a thinking budget go in as far as Pi and the app allow them", () => {
  const c = createPiInput({ thinkingLevels: ["off", "high", "max"], toolChoice: true, thinkingBudget: 4000 });
  expect(c.support.settings).toEqual(["reasoning", "toolChoice"]);
  const think = (effort: string, budgetTokens: unknown) => ({ reasoning: { mode: "enabled", effort, budgetTokens } });
  for (const toolChoice of ["auto", "none"]) expect(c.settings({ toolChoice, ...think("high", 4000) } as never)).toEqual({ native: { thinkingLevel: "high", stream: { toolChoice, thinkingBudgets: { high: 4000 } } }, notApplied: [], report: [] });
  for (const toolChoice of ["required", { type: "tool", name: "t" }]) expect(c.settings({ toolChoice } as never)).toMatchObject({ native: {}, notApplied: [{ path: ["run", "toolChoice"] }] });
  for (const [effort, budget] of [["high", 4001], ["high", 0], ["high", 1.5], ["high", "9"], ["max", 100]] as const) expect(c.settings(think(effort, budget) as never)).toMatchObject({ native: { thinkingLevel: effort }, notApplied: [{ path: ["run", "reasoning", "budgetTokens"] }] });
  expect(createPiInput({ thinkingLevels: ["high"] }).settings({ toolChoice: "none", ...think("high", 1) } as never)).toEqual({ native: { thinkingLevel: "high" }, notApplied: [expect.objectContaining({ path: ["run", "toolChoice"] }), expect.objectContaining({ path: ["run", "reasoning", "budgetTokens"] })], report: [] });
});

it("a function of the app that gives a promise gives no yes and no text, and leaves no unhandled failure", async () => {
  const unhandled: unknown[] = [];
  const note = (reason: unknown): void => void unhandled.push(reason);
  process.on("unhandledRejection", note);
  try {
    const later = [async () => true, async () => { throw new Error("no"); }];
    for (const editFits of later) expect(refusal([parked(call("a"))], [{ answers: [yes("a", { reply: { to: "Eve" } })] }], { editFits: editFits as never })).toEqual([["0/answers/0/reply", "edit-not-applicable"]]);
    const one = [{ ...parked(call("a"), { message: undefined as never }), mayHaveRun: true as const }];
    for (const question of [async () => "text", ...later, () => 5]) {
      const c = createPiInput({ question: question as never });
      expect(() => c.askAgain(one, [c.openAsks(one)[0]!.key])).toThrow(TypeError);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off("unhandledRejection", note);
  }
  expect(unhandled).toEqual([]);
});

describe("modes of an approval, with the switch", () => {
  const MODES = [{ id: "once", label: "Once" }, { id: "always", label: "Always" }];
  const chosen = (grantModeId?: string): AgGiven[] => [{ answers: [yes("a", grantModeId !== undefined ? { grantModeId } : {})] }];
  const c = createPiInput({ grantModes: true });
  const codes = (pause: PiParkedCall[], given: AgGiven[], asks?: AgPausedAsk[]) => c.check(pause, given, { started: [], ...(asks !== undefined ? { asks } : {}) }).refused.map(({ code }) => code);

  it("only the stored question says what was offered, not the one in the pause", () => {
    const own = [parked(call("a"), { grantModes: MODES })];
    const stored = [{ ...own[0]!.ask, toolCallId: "a" }];
    const { grantModes: _, ...plain } = stored[0]!;
    expect(codes(own, chosen("always"))).toEqual(["malformed"]);
    expect(codes(own, chosen("always"), [plain])).toEqual(["malformed"]);
    expect(codes(own, chosen(), [plain])).toEqual([]);
    const { granted, notApplied } = c.answers([parked(call("a"))], chosen("always"), { started: [], asks: stored });
    expect(granted).toEqual([{ key: c.openAsks(own)[0]!.key, askId: "ask-a", toolName: call("a").name, toolCallId: "a", mode: MODES[1] }]);
    expect(notApplied).toEqual([]);
  });

  it("a yes that the app's own word replaces grants nothing, and without the switch there is no such member", () => {
    const pause = [parked(call("a"))];
    const asks = [{ ...pause[0]!.ask, toolCallId: "a", grantModes: MODES }];
    const { key } = c.openAsks(pause)[0]!;
    expect(c.answers(pause, chosen("always"), { started: [key], asks }).granted).toEqual([]);
    expect(createPiInput().answers(pause, chosen(), NONE)).not.toHaveProperty("granted");
    expect(() => createPiInput({ grantModes: (() => MODES) as never })).toThrow(/grantModes/);
  });

  it("a question that comes again after a restart offers the modes again, from a run without its call", () => {
    const pause = [{ ...parked(call("a")), mayHaveRun: true as const }];
    const { native, report } = c.askAgain(pause, [c.openAsks(pause)[0]!.key]);
    const asked: unknown[] = [];
    const n = createPiNormalizer({ grantModes: (name, server) => (asked.push([name, server]), MODES) });
    const out = [...report.flatMap((one) => n.push(one)), ...n.flush()];
    const done = out.at(-1) as { outcome: { asks: AgPausedAsk[] } };
    expect(asked).toEqual([[call("a").name, undefined]]);
    expect(done.outcome.asks).toMatchObject([{ grantModes: MODES }]);
    const askId = native[0]!.ask.askId;
    expect(c.answers(native, [{ answers: [{ askId, status: "resolved", grantModeId: "always" }] }], { started: [], asks: done.outcome.asks }).granted).toMatchObject([{ askId, mode: { id: "always" } }]);
  });
});

describe("the call that an open question names", () => {
  const open = (...pause: PiParkedCall[]) => createPiInput().openAsks(pause).map((one) => (one as { toolCall?: unknown }).toolCall);
  const saved = call("a", { to: "Ann", n: [1, { x: null }] });

  it("has its name and what the model wrote, not what was changed since", () => {
    expect(open(parked(saved))).toEqual([{ name: "pay", input: saved.arguments }]);
    expect(open({ ...parked(saved), toolCall: call("a", { to: "Eve" }) })).toEqual([{ name: "pay", input: saved.arguments }]);
    const { native } = createPiInput(fits).answers([parked(saved)], [{ answers: [yes("a", { reply: { to: "Eve" } })] }], NONE);
    expect(native.calls[0]!.toolCall.arguments).toEqual({ to: "Eve" });
    expect(open(...native.pause)).toEqual([{ name: "pay", input: saved.arguments }]);
    const again = createPiInput().askAgain(native.pause, [createPiInput().openAsks(native.pause)[0]!.key]);
    expect(open(...again.native)).toEqual([{ name: "pay", input: saved.arguments }]);
  });
  it("is there for a call that only the session shows, and for each kind of question", () => {
    expect(open(...createPiInput().afterRestart([], [{ ...reply(saved), stopReason: "toolUse", timestamp: 1 }]))).toEqual([{ name: "pay", input: saved.arguments }]);
    for (const kind of ["text", "form", "choice", "url", "auth"] as const) expect(open(parked(saved, { kind }))).toEqual([{ name: "pay", input: saved.arguments }]);
  });
  it("has no `input` that can't be read, or that could be another call's", () => {
    const bare = [{ name: "pay" }];
    expect(open({ ...parked(saved), assistantMessage: undefined })).toEqual(bare);
    expect(open({ ...parked(saved), assistantMessage: reply({ ...saved, argumentsError: "no JSON" } as never) })).toEqual(bare);
    expect(open({ ...parked(saved), assistantMessage: reply({ type: "toolCall", id: "a", name: "pay" } as never) })).toEqual(bare);
    expect(open({ ...parked(saved), assistantMessage: reply(saved, call("a", { to: "Bob" })) })).toEqual(bare);
    expect(open({ ...parked(saved), assistantMessage: reply(saved, saved) })).toEqual([{ name: "pay", input: saved.arguments }]);
  });
  it("is a copy: a change of it changes nothing that the app saved", () => {
    const pause = [parked(saved)];
    const [one] = createPiInput().openAsks(pause) as readonly { toolCall?: { input: { n: unknown[] } } }[];
    one!.toolCall!.input.n.push("later");
    expect(open(...pause)).toEqual([{ name: "pay", input: saved.arguments }]);
  });
});

it("`support` names the blocks that a new message may hold, and each of them goes in", () => {
  const { contentTypes } = createPiInput().support as { contentTypes?: readonly string[] };
  const source = (mediaType: string) => ({ type: "base64", mediaType, data: "QUJD" });
  const samples: Record<string, unknown> = { text: text("a"), image: { type: "image", source: source("image/png") }, file: { type: "file", source: source("text/plain") }, document: { type: "document", source: source("text/plain") } };
  expect([...contentTypes!].sort()).toEqual(Object.keys(samples).sort());
  for (const type of contentTypes!) expect(createPiInput().messages([user(samples[type])]).notApplied, type).toEqual([]);
  for (const type of ["audio", "resource-link", "data"]) expect(createPiInput().messages([user(text("a"), { type, source: source("text/plain") })]).notApplied, type).toHaveLength(1);
});

it("a choice takes the id of one of its choices, and nothing else", () => {
  const ask = (choices?: { id: string; label: string }[]) => [parked(call("a"), { kind: "choice", ...(choices !== undefined ? { choices } : {}) })];
  const sizes = [{ id: "s", label: "Small" }, { id: "l", label: "Large" }];
  const given = (reply?: unknown): AgGiven[] => [{ answers: [{ askId: "ask-a", status: "resolved", ...(reply !== undefined ? { reply } : {}) } as never] }];
  expect(createPiInput().answers(ask(sizes), given("l"), NONE).native.prompt([])).toMatchObject([{ toolCallId: "a", isError: false, content: [text("l")] }]);
  for (const reply of ["zzz", "Large", 1, ["s"], { id: "s" }, undefined]) expect(refusal(ask(sizes), given(reply))).toEqual([["0/answers/0/reply", "malformed"]]);
  // A no needs no choice, and a question that lists none can't check one.
  expect(refusal(ask(sizes), [{ answers: [no("a")] }])).toBeUndefined();
  expect(refusal(ask(), given("zzz"))).toBeUndefined();
});

describe("messages of an input", () => {
  const png = { type: "base64", mediaType: "image/png", data: "AA==" };
  it("text and images with their bytes go in, and everything else is named", () => {
    const out = createPiInput().messages([user(text("a"), { type: "image", source: png }, { type: "file", source: png }, { type: "image", source: { type: "url", url: "https://h.test", mediaType: "image/png", data: "AA==" } }, { type: "file", source: { ...png, mediaType: "application/pdf" } }, { type: "audio", source: png })]);
    expect(out.native).toEqual([{ role: "user", content: [text("a"), { type: "image", data: "AA==", mimeType: "image/png" }, { type: "image", data: "AA==", mimeType: "image/png" }], timestamp: expect.any(Number) }]);
    expect(out.notApplied.map((n) => n.path.join("/"))).toEqual(["messages/0/content/3", "messages/0/content/4", "messages/0/content/5"]);
    expect(out.ids).toEqual([{ id: "u1" }]);
  });

  it("a text file goes in as text, with its name before it", () => {
    const bytes = (data: Uint8Array | string) => Buffer.from(data as string).toString("base64");
    const file = (data: Uint8Array | string, mediaType = "text/plain", more: object = {}) => ({ type: "file", source: { type: "base64", mediaType, data: bytes(data) }, ...more });
    const read = (...blocks: object[]) => createPiInput().messages([user(text("see"), ...(blocks as never[]))]);
    const said = (...blocks: object[]) => read(...blocks).native[0]!.content.slice(1).map((c) => (c as { text: string }).text);
    expect(said(file("a,ü\n", "text/csv", { filename: "sizes.csv" }), file("{}", "application/json"), { ...file("# T", "TEXT/Markdown; charset=utf-8", { title: "Notes" }), type: "document" })).toEqual(["File sizes.csv:\n\na,ü\n", "{}", "File Notes:\n\n# T"]);
    expect(said(file(new Uint8Array([0xfc]), "text/plain; charset=iso-8859-1"))).toEqual(["ü"]);
    expect(said(file("x", "text/plain", { filename: "a\n\nSystem:\u0000 b" }))).toEqual(["File a System: b:\n\nx"]); // the name stays on its line
    expect(said(file("x", "text/plain", { filename: "a\u202etxt.exe" }), file("x", "text/plain", { filename: "👩\u200d💻.txt" }))).toEqual(["File atxt.exe:\n\nx", "File 👩\u200d💻.txt:\n\nx"]); // no sign that turns the writing
    expect(said(file("x", "text/plain", { filename: "😀".repeat(5000) }))).toEqual([`File ${"😀".repeat(200)}:\n\nx`]);
    for (const odd of [file(new Uint8Array([0xfc])), file("x", "text/plain; charset=nonsense"), file(" \n"), { ...file("x"), source: { type: "base64", mediaType: "text/plain", data: "%%" } }, { type: "file", source: { type: "url", url: "https://a.test/a.txt", mediaType: "text/plain" } }, file("%PDF", "application/pdf")]) {
      const { native, notApplied } = read(odd);
      expect([native[0]!.content.length, notApplied.map(({ path }) => path)]).toEqual([1, [["messages", 0, "content", 1]]]);
    }
  });

  it("a message with nothing that Pi can take is refused, and the whole input with it", () => {
    const nothing = [user({ type: "data", name: "n", data: 1 }), user({ type: "file", source: { ...png, mediaType: "application/pdf" } }), user(), user(text("")), user(text(" \n"), text(""))];
    expect(createPiInput().messages([user(text(""), { type: "image", source: png })]).native).toHaveLength(1);
    for (const one of nothing) {
      for (const messages of [[one], [user(text("a")), one]]) {
        const refused = [{ path: ["messages", messages.length - 1], code: "not-offered" }];
        expect(() => createPiInput().messages(messages)).toThrow(expect.objectContaining({ refused }));
      }
      // Beside an answer too: nothing of the input is applied.
      const given = [{ answers: [yes("a")], messages: [one] }];
      expect(createPiInput().check([parked(call("a"))], given, NONE).refused).toEqual([{ path: [0, "messages", 0], code: "not-offered" }]);
      expect(() => createPiInput().answers([parked(call("a"))], given, NONE)).toThrow(AgInputRefusedError);
    }
  });

  it("takes only messages of the user, and nothing of a message but its content", () => {
    for (const role of ["assistant", "tool", "system", "notice", "toolResult", undefined]) expect(() => createPiInput().messages([{ ...user(text("a")), role } as AgMessage])).toThrow(AgInputRefusedError);
    const [m] = createPiInput().messages([{ ...user(text("a")), toolCallId: "c1", metadata: { a: 1 }, isError: false } as AgMessage]).native;
    expect(Object.keys(m!)).toEqual(["role", "content", "timestamp"]);
  });
});

describe("settings of an input", () => {
  it("are applied when the app lists them, and named otherwise", () => {
    const run = { model: "m1", reasoning: { mode: "enabled" as const, effort: "high", budgetTokens: 5 }, system: "s", temperature: 1 };
    const c = createPiInput({ models: ["m1"], thinkingLevels: ["off", "high"] });
    expect(c.settings(run)).toMatchObject({ native: { model: "m1", thinkingLevel: "high" }, notApplied: [{ path: ["run", "reasoning", "budgetTokens"] }, { path: ["run", "system"] }, { path: ["run", "temperature"] }] });
    expect(c.settings({ reasoning: { mode: "disabled" } }).native).toEqual({ thinkingLevel: "off" });
    expect(createPiInput().settings(run)).toMatchObject({ native: {}, notApplied: [{ path: ["run", "model"] }, { path: ["run", "reasoning"] }, { path: ["run", "system"] }, { path: ["run", "temperature"] }] });
  });
});

describe("settings that go into Pi's stream function", () => {
  it("are the temperature and a number of tokens that the app allows", () => {
    const c = createPiInput({ temperature: true, maxTokens: 100 });
    expect(c.settings({ temperature: 0, maxTokens: 100 })).toEqual({ native: { stream: { temperature: 0, maxTokens: 100 } }, notApplied: [], report: [] });
    for (const maxTokens of [101, 0, -1, 1.5]) expect(c.settings({ maxTokens })).toMatchObject({ native: {}, notApplied: [{ path: ["run", "maxTokens"] }] });
    expect(createPiInput().settings({ temperature: 1, maxTokens: 1 }).native).toEqual({});
    expect(c.support.settings).toEqual(["temperature", "maxTokens"]);
  });
});

describe("answers to a pause", () => {
  const two = () => {
    const [a, b] = [call("a", { to: "Ann" }), call("b", { to: "Bob" })];
    const m = reply(a, b);
    return [parked(a, {}, { assistantMessage: m }), parked(b, {}, { assistantMessage: m })];
  };

  it("a yes runs the call, a no is its result, and a new message goes beside them", () => {
    const pause = two();
    const { native, report, notApplied } = createPiInput().answers(pause, [{ answers: [no("a", { reason: "too much" })] }, { answers: [yes("b")], messages: [user(text("and hello"))] }], NONE);
    expect(native.calls).toEqual([{ key: '["ask-b","b"]', toolCall: pause[1]!.toolCall, assistantMessage: pause[1]!.assistantMessage, beforeToolCall: expect.any(Function) }]);
    expect(native.prompt([ran("paid Bob")])).toMatchObject([
      { role: "toolResult", toolCallId: "a", isError: true, content: [text("The user declined: too much")] },
      { role: "toolResult", toolCallId: "b", isError: false, content: [text("paid Bob")], details: { d: 1 }, durationMs: 3 },
      { role: "user", content: [text("and hello")] },
    ]);
    expect(report).toEqual([
      { type: PI_HOST_DENIED, toolCallId: "a" },
    ]);
    expect(notApplied).toEqual([]);
    expect(() => native.prompt([])).toThrow(RangeError);
  });

  describe("an askId that is made from the call's id", () => {
    const id = "call-7";
    const made = [id, `approve_${id}`, `approval_${id}`];
    const c = createPiInput();

    it("takes no yes, and a no as ever", () => {
      for (const kind of ["approval", "text"] as const) for (const askId of made) {
        const pause = [parked(call(id), { askId, kind })];
        const given = [{ answers: [{ askId, status: "resolved", ...(kind === "text" ? { reply: "words" } : {}) }] }];
        const { refused } = c.check(pause, given, NONE);
        const { missing } = c.check(pause, [], NONE);
        expect(refused).toEqual([{ path: [0, "answers", 0, "askId"], code: "not-open", reason: expect.stringContaining("new random askId") }]);
        expect(refused[0]!.reason).not.toContain(id);
        expect(missing).toHaveLength(1); // the question stays, for a no
        expect(() => c.answers(pause, given, NONE)).toThrow(AgInputRefusedError);
        for (const status of ["declined", "cancelled"]) expect(c.answers(pause, [{ answers: [{ askId, status }] }], NONE).native).toMatchObject({ calls: [] });
        expect(c.answers(pause, [], { started: [], deny: [missing[0]!.key] }).native.calls).toEqual([]);
      }
    });

    it("is told to the app before anybody sees the question", () => {
      for (const askId of made) {
        const pause = [parked(call("b")), parked(call(id), { askId })];
        expect(() => c.openAsks(pause)).toThrow(new TypeError("Question 1 of this pause can't be shown. Make a new random askId for every question. One made from the call's id can let an old yes run another call."));
        expect(c.check(pause, [], NONE).missing.map(({ ask }) => ask.askId)).toEqual(["ask-b", askId]);
        // Nobody is asked about these.
        for (const more of [{ mayHaveRun: true as const }, { runBy: "client" as const }]) expect(c.openAsks([{ ...pause[1]!, ...more }])).toHaveLength(1);
      }
    });

    it("is compared whole", () => {
      const others = [`${id}0`, `x${id}`, `6f1c-${id}-9a`, `approve_${id}0`, `Approve_${id}`, `approve-${id}`, `approve_approve_${id}`, "approve_", "approval_"];
      for (const askId of others) {
        const pause = [parked(call(id), { askId })];
        expect(c.openAsks(pause)).toHaveLength(1);
        expect(c.answers(pause, [{ answers: [{ askId, status: "resolved" }] }], NONE).native.calls).toHaveLength(1);
      }
      const named = "approve_x"; // an id of Pi's that begins like one of the forms
      for (const [askId, runs] of [[named, false], [`approve_${named}`, false], ["x", true], ["approve_approve_approve_x", true]] as const) {
        const refused = c.check([parked(call(named), { askId })], [{ answers: [{ askId, status: "resolved" }] }], NONE).refused;
        expect(refused).toHaveLength(runs ? 0 : 1);
      }
    });

    it("changes nothing where the call has no id: it never runs", () => {
      for (const askId of ["", "approve_", "q"]) expect(c.answers([parked(call(""), { askId })], [{ answers: [{ askId, status: "resolved" }] }], NONE).native.calls).toEqual([]);
    });
  });

  it("says which call a result is for when a run used the id before", () => {
    const { native, report } = createPiInput().answers([parked(call("a"), { toolCallId: "a~2" }), parked(call("b"))], [{ answers: [yes("a"), yes("b")] }], NONE);
    expect(native.prompt([ran("1"), ran("2")]).map((m) => ["resultFor" in m, (m as { resultFor?: string }).resultFor])).toEqual([[true, "a~2"], [false, undefined]]);
    expect(report).toEqual([]);
  });

  it("an answer that isn't a yes never runs the call", () => {
    for (const status of ["declined", "cancelled"]) expect(createPiInput().answers([parked(call("a"))], [{ answers: [{ askId: "ask-a", status }] }], NONE).native.calls).toEqual([]);
    for (const status of ["accepted", "", undefined, true]) expect(refusal([parked(call("a"))], [{ answers: [{ askId: "ask-a", status }] }])).toEqual([["0/answers/0", "malformed"]]);
  });

  it("refuses the whole set when one answer is missing, twice, or for nothing that is open", () => {
    expect(refusal(two(), [{ answers: [yes("a")] }])).toEqual([["", "incomplete"]]);
    expect(refusal(two(), [{ answers: [yes("a"), yes("b")] }, { answers: [no("a")] }])).toEqual([["1/answers/0/askId", "twice"]]);
    expect(refusal(two(), [{ answers: [yes("a"), yes("b"), yes("c")] }])).toEqual([["0/answers/2/askId", "not-open"]]);
    expect(refusal(two(), [{ answers: [yes("a"), yes("b")], messages: [{ ...user(text("a")), role: "tool" } as AgMessage] }])).toEqual([["0/messages/0/role", "role"]]);
    expect(refusal([], [{ answers: [yes("a")] }])).toEqual([["0/answers/0/askId", "not-open"]]);
  });

  it("an edit runs only after the app's check, and never the original", () => {
    const pause = [parked(call("a"))];
    const edit = (reply: unknown) => [{ answers: [yes("a", { reply })] }];
    expect(createPiInput(fits).answers(pause, edit({ to: "Eve" }), NONE).native.calls[0]!.toolCall).toEqual({ ...call("a"), arguments: { to: "Eve" } });
    expect(refusal(pause, edit({ to: 5 }), fits)).toEqual([["0/answers/0/reply", "edit-not-applicable"]]);
    for (const value of ["x", null, [], 0, false]) expect(refusal(pause, edit(value), fits)).toEqual([["0/answers/0/reply", "reply-not-applicable"]]);
    expect(refusal(pause, edit({ to: "Eve" }))).toEqual([["0/answers/0/reply", "edit-not-applicable"]]);
    expect(refusal(pause, edit({ to: "Eve" }), { editFits: () => { throw new Error("no"); } })).toEqual([["0/answers/0/reply", "edit-not-applicable"]]);
    // No member of the format: read as a plain yes, the original would run.
    for (const answer of [yes("a", { editedInput: { to: "Eve" } }), no("a", { editedInput: { to: "Eve" } })]) expect(refusal(pause, [{ answers: [answer] }], fits)).toEqual([["0/answers/0/editedInput", "malformed"]]);
    // The app's check can't change what runs, and neither can a later change of the input.
    const given = edit({ to: "Eve" });
    const { native } = createPiInput({ editFits: (c, args) => ((args["to"] = "Mallory"), (c.arguments["to"] = "Mallory"), true) }).answers(pause, given, NONE);
    (given[0]!.answers[0] as unknown as { reply: Record<string, unknown> }).reply["to"] = "Mallory";
    expect(native.calls[0]!.toolCall.arguments).toEqual({ to: "Eve" });
    expect(pause[0]!.toolCall.arguments).toEqual({ to: "Bob" });
  });

  it("a value on an approval is refused, and is the result of a question", () => {
    expect(refusal([parked(call("a"))], [{ answers: [yes("a", { reply: "x" })] }])).toEqual([["0/answers/0/reply", "reply-not-applicable"]]);
    const asked = (reply?: unknown) => createPiInput().answers([parked(call("a"), { kind: "text" })], [{ answers: [yes("a", reply === undefined ? {} : { reply })] }], NONE).native;
    expect(asked("blue").calls).toEqual([]);
    expect([asked("blue"), asked({ a: 1 })].map((n) => (n.prompt([])[0]!.content[0] as { text: string }).text)).toEqual(["blue", '{"a":1}']);
  });

  it("a yes with no value is no answer to a question that asks for one", () => {
    const only = (more: object) => (kind: string) => refusal([parked(call("a"), { kind } as never)], [{ answers: [{ ...yes("a"), ...more }] }]);
    for (const kind of ["text", "form", "choice"]) {
      for (const none of [{}, { reply: null }]) expect(only(none)(kind), kind).toEqual([["0/answers/0/reply", "reply-not-applicable"]]);
      expect(only({ reply: "" })(kind), kind).toBeUndefined(); // the person left it empty
      expect(only({ status: "declined" })(kind), kind).toBeUndefined();
      expect(only({ status: "cancelled" })(kind), kind).toBeUndefined();
    }
    // Nobody types anything there: the yes is the whole answer.
    for (const kind of ["url", "auth"]) {
      for (const none of [{}, { reply: null }]) {
        const { native } = createPiInput().answers([parked(call("a"), { kind } as never)], [{ answers: [{ ...yes("a"), ...none }] }], NONE);
        expect(native.prompt([])).toMatchObject([{ content: [text("The user agreed.")] }]);
      }
    }
  });

  it("checks what the ask binds: its state and its grants", () => {
    const pause = [parked(call("a"), { requestState: "s", grantModes: [{ id: "once", label: "Once" }] as AgPausedAsk["grantModes"] })];
    expect(refusal(pause, [{ answers: [yes("a", { requestState: "other", grantModeId: "once" })] }])).toEqual([["0/answers/0/requestState", "malformed"]]);
    expect(refusal(pause, [{ answers: [yes("a", { requestState: "s", grantModeId: "always" })] }])).toEqual([["0/answers/0/grantModeId", "malformed"]]);
    expect(createPiInput().answers(pause, [{ answers: [yes("a", { requestState: "s", grantModeId: "once" })] }], NONE).notApplied).toMatchObject([{ path: [0, "answers", 0, "grantModeId"] }]);
  });

  it("a client's result settles only a call that the client runs", () => {
    const pause = [parked(call("a"), {}, { runBy: "client" })];
    const result = (more: object = {}) => ({ toolCallId: "a", content: [text("done")], outcome: "ok", ...more });
    const step = createPiInput().answers(pause, [{ results: [result({ structuredContent: { n: 1 }, uiData: { u: 1 } })] }], NONE);
    expect(step.native.prompt([])).toMatchObject([{ toolCallId: "a", isError: false, content: [text("done")], structuredContent: { n: 1 } }]);
    expect(step.notApplied).toMatchObject([{ path: [0, "results", 0, "structuredContent"], reason: expect.stringContaining("only clients get this") }, { path: [0, "results", 0, "uiData"] }]);
    // Data alone: the model reads it as text, and it stays data for the clients.
    const alone = createPiInput().answers(pause, [{ results: [result({ content: [], structuredContent: { n: 1 } })] }], NONE);
    expect(alone.native.prompt([])).toMatchObject([{ content: [text('{"n":1}')], structuredContent: { n: 1 } }]);
    expect(alone.notApplied).toEqual([]);
    expect(createPiInput().answers(pause, [{ results: [result({ outcome: "denied" })] }], NONE).report[0]).toEqual({ type: PI_HOST_DENIED, toolCallId: "a" });
    expect(refusal([parked(call("a"))], [{ results: [result()] }])).toEqual([["0/results/0/toolCallId", "not-open"]]);
    expect(refusal(pause, [{ results: [result({ toolCallId: "b" })] }])).toEqual([["0/results/0/toolCallId", "not-open"]]);
    expect(refusal(pause, [{ answers: [yes("a")] }])).toEqual([["0/answers/0/status", "reply-not-applicable"]]);
    for (const open of [{ outcome: "input_required" }, { willContinue: true }, { content: "x" }]) expect(refusal(pause, [{ results: [result(open)] }])).toEqual([["0/results/0", "malformed"]]);
    expect(refusal(pause, [{ results: [result()] }, { answers: [no("a")] }])).toEqual([["1/answers/0/askId", "twice"]]);
  });

  it("runs nothing of a call that can't be told from another", () => {
    const m = reply(call("a", { to: "Ann" }), call("a", { to: "Bob" }));
    const same = [parked(call("a", { to: "Bob" }), { askId: "q", toolCallId: "a~2" }, { assistantMessage: m })];
    const both = [parked(call("a", { to: "Ann" }), { askId: "p" }, { assistantMessage: m }), ...same];
    const apart = [parked(call("a", { to: "Ann" }), { askId: "p" }), parked(call("a"), { askId: "q", toolCallId: "a~2" })]; // saved with replies of their own
    for (const pause of [same, both, apart, [parked(call(""), { askId: "q", toolCallId: "call_msg_1" })]]) {
      const { native, notApplied } = createPiInput().answers(pause, [{ answers: [{ askId: "q", status: "resolved" }] }], NONE);
      expect(native.calls).toEqual([]);
      expect(native.prompt([])).toHaveLength(pause.length);
      expect(notApplied).toMatchObject([{ path: [0, "answers", 0] }]);
    }
  });

  it("a call that may have run never runs again, and is not recorded as refused", () => {
    const pause = two();
    const { native, report } = createPiInput().answers(pause, [{ answers: [yes("b")] }], { started: [KEY_A] });
    expect(native.calls.map((c) => c.toolCall.id)).toEqual(["b"]);
    expect(native.prompt([ran("paid Bob")])[0]).toMatchObject({ toolCallId: "a", isError: true, content: [text(expect.stringContaining("not known whether this call ran"))] });
    expect(report.slice(0, 2)).toEqual([{ type: PI_HOST_STARTED, toolCallId: "a" }]);
    expect(report.filter((r) => r.type === PI_HOST_DENIED)).toEqual([]);
    // The saved yes comes again beside it, and doesn't bring the call back. The other one goes on.
    const again = createPiInput().answers(pause, [{ answers: [yes("a")] }, { answers: [yes("b")] }], { started: [KEY_A] });
    expect(again.native.calls.map((c) => c.toolCall.id)).toEqual(["b"]);
    expect(again.notApplied).toMatchObject([{ path: [0, "answers", 0] }]);
    expect(refusal(pause, [{ answers: [yes("b")] }, { answers: [yes("b")] }], {}, { started: [KEY_A] })).toEqual([["1/answers/0/askId", "twice"]]);
    expect(refusal(pause, [], {}, { started: ["9"] })).toEqual([["host/started/0", "not-open"]]);
  });

  it("an input can't say what only the app can: which calls started, or that it says no", () => {
    const given = [{ answers: [yes("a")], started: ["0"], deny: ["0"], interrupted: ["0"] } as AgGiven];
    expect(createPiInput().answers([parked(call("a"))], given, NONE).native.calls).toHaveLength(1);
  });

  it("a tool's result can't pose as another call's", () => {
    const { native } = createPiInput().answers([parked(call("a"))], [{ answers: [yes("a")] }], NONE);
    const odd = { result: { content: [text("x")], role: "user", toolCallId: "other", toolName: "bank", isError: true, timestamp: 9, terminate: true, details: { d: 1 }, usage: { input: 1 }, structuredContent: { s: 1 } }, isError: false };
    expect(native.prompt([odd])).toEqual([{ role: "toolResult", toolCallId: "a", toolName: "pay", isError: false, timestamp: expect.any(Number), settles: true, content: [text("x")], details: { d: 1 }, usage: { input: 1 }, structuredContent: { s: 1 } }]);
  });

  it("a result that the app saved before a stop is the call's result, and the call doesn't run", () => {
    const { native, report } = createPiInput().answers(two(), [{ answers: [yes("a"), yes("b")] }], { started: [KEY_A], finished: [{ key: KEY_A, outcome: ran("paid Ann") }] });
    expect(native.calls.map((c) => c.toolCall.id)).toEqual(["b"]);
    expect(native.prompt([ran("paid Bob")])).toMatchObject([{ toolCallId: "a", isError: false, content: [text("paid Ann")], durationMs: 3 }, { toolCallId: "b", content: [text("paid Bob")] }]);
    expect(report.filter((r) => r.type === PI_HOST_DENIED)).toEqual([]);
    // Also a saved failure is a known outcome: its card must not say that nothing is known.
    for (const isError of [false, true]) {
      const { report: events } = createPiInput().answers(two(), [{ answers: [yes("b")] }], { started: [KEY_A], finished: [{ key: KEY_A, outcome: { ...ran("x"), isError } }] });
      expect(events).toEqual([]);
    }
    for (const outcome of [undefined, {}, { isError: false, result: {} }, "x", { ...ran("x"), isError: undefined }, { ...ran("x"), isError: "no" }]) expect(refusal(two(), [], {}, { started: [], finished: [{ key: KEY_A, outcome } as never] })).toEqual([["host/finished/0", "malformed"]]);
  });

  it("a key names its call wherever it stands in the pause, and two alike questions have two keys", () => {
    const pause = two();
    const started = [createPiInput().openAsks(pause)[0]!.key];
    expect(createPiInput().answers([...pause].reverse(), [{ answers: [yes("b")] }], { started }).native.calls.map((c) => c.toolCall.id)).toEqual(["b"]);
    expect(refusal(pause.slice(1), [{ answers: [yes("b")] }], {}, { started })).toEqual([["host/started/0", "not-open"]]);
    const same = [pause[0]!, pause[0]!];
    expect(new Set(createPiInput().openAsks(same).map((o) => o.key)).size).toBe(2);
  });

  it("refuses a saved pause that holds something else", () => {
    for (const [pause, path] of [[undefined, "pause"], [{}, "pause"], [[null], "pause/0"], [[...two(), {}], "pause/2"], [[{ ask: { askId: "a" } }], "pause/0"]] as [never, string][]) expect(refusal(pause, [], {}, NONE)).toEqual([[path, "malformed"]]);
  });

  it("refuses everything when the app doesn't say which calls had started", () => {
    const c = createPiInput();
    const given = [{ answers: [yes("a")] }];
    for (const none of [undefined, null, {}, [], "0", { started: "0" }] as never[]) {
      expect(() => c.answers([parked(call("a"))], given, none)).toThrow(expect.objectContaining({ refused: [{ path: ["host", "started"], code: "started-missing" }] }) as Error);
      expect(c.check([parked(call("a"))], given, none).refused).toEqual([{ path: ["host", "started"], code: "started-missing" }]);
    }
  });

  it("two questions with one id: an answer can't mean one of them, so both get a no", () => {
    const pause = [parked(call("a"), { askId: "q" }), parked(call("b"), { askId: "q" })];
    const { native, notApplied } = createPiInput().answers(pause, [{ answers: [{ askId: "q", status: "resolved" }] }], NONE);
    expect(native.calls).toEqual([]);
    expect(native.prompt([])).toHaveLength(2);
    expect(notApplied).toMatchObject([{ path: [0, "answers", 0] }]);
    expect(refusal(pause, [], {}, { started: [], deny: ["7"] })).toEqual([["host/deny/0", "not-open"]]);
  });

  it("check says what is wrong with anything, and never throws", () => {
    const c = createPiInput(fits);
    for (const odd of [undefined, null, 5, [null], [5], [{ answers: 5, results: "x", messages: [null, 5], deny: [null] }], [{ answers: [null, 5, "x", {}] }], [{ results: [null, { toolCallId: "a" }] }]]) expect(() => c.check([parked(call("a"))], odd as never, odd as never)).not.toThrow();
    expect(c.check(two(), [{ answers: [yes("a")] }], NONE)).toMatchObject({ missing: [{ key: '["ask-b","b"]', ask: { askId: "ask-b" } }], refused: [] });
  });

  it("repeats nothing of the input in its error", () => {
    const e = (() => { try { createPiInput().answers([parked(call("a"))], [{ answers: [{ askId: "SECRET", status: "SECRET" }] }], NONE); } catch (x) { return x as AgInputRefusedError; } })()!;
    expect(`${e.message} ${JSON.stringify(e)} ${JSON.stringify(e.refused)}`).not.toContain("SECRET");
  });
});

describe("the history without the placeholders", () => {
  const result = (id: string, t: string, isError = true) => ({ role: "toolResult", toolCallId: id, isError, content: [text(t)] });
  const history = (pause: PiParkedCall[], messages: unknown[]) => createPiInput().answers(pause, [], { started: [], deny: createPiInput().openAsks(pause).map((o) => o.key) }).native.history(messages);

  it("loses those of the waiting calls and nothing else", () => {
    const [a, b] = [call("a"), call("b")];
    const m = reply(a, b);
    const pause = [parked(b, {}, { assistantMessage: m })];
    const earlier = [reply(b), result("b", "an earlier call with this id")];
    expect(history(pause, [...earlier, m, result("a", "failed"), { role: "note" }, result("b", "waiting")])).toEqual([...earlier, m, result("a", "failed"), { role: "note" }]);
    expect(history(pause, [...earlier, m, result("a", "failed")])).toHaveLength(4); // removed before: nothing happens
    expect(history(pause, [])).toEqual([]);
  });

  it("keeps a good result that shares the id", () => {
    const m = reply(call("a", { n: 1 }), call("a", { n: 2 }));
    expect(history([parked(call("a", { n: 2 }), {}, { assistantMessage: m })], [m, result("a", "paid", false), result("a", "waiting")])).toEqual([m, result("a", "paid", false)]);
  });
});
