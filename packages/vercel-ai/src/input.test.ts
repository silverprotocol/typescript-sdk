/** The input converter, against the AI SDK's own `streamText` with a model that is written here. */
import * as ai from "ai";
import { jsonSchema, streamText, tool, type LanguageModel, type ModelMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import { type AgGiven, AgInputRefusedError, type AgMessage, type JsonValue, reduce, Reducer, RESULT_UNKNOWN } from "@silverprotocol/core";
import { createVercelInput, createVercelNormalizer, type VercelStep } from "./index.js";

// What the oldest supported version doesn't have.
const { experimental_createSteering, isStepCount = (ai as unknown as { stepCountIs: typeof ai.isStepCount }).stepCountIs } = ai as Partial<typeof ai>;

type Part = { type: string; [k: string]: unknown };
const finish = (unified: string): Part => ({ type: "finish", finishReason: { unified, raw: unified }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } });
const ANSWER: Part[] = [{ type: "text-start", id: "0" }, { type: "text-delta", id: "0", delta: "ok" }, { type: "text-end", id: "0" }, finish("stop")];
const call = (toolCallId: string, toolName: string, input: JsonValue = { n: 1 }): Part => ({ type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) });
const isInput = (v: unknown): v is { n: number } => typeof v === "object" && v !== null && typeof (v as { n?: unknown }).n === "number";
const schema = (change: (n: number) => number = (n) => n) =>
  jsonSchema<{ n: number }>({ type: "object", properties: { n: { type: "number" } }, required: ["n"] }, { validate: (v) => (isInput(v) ? { success: true, value: { n: change(v.n) } } : { success: false, error: new Error("no number") }) });

async function run(messages: ModelMessage[], replies: Part[][] = [], more: { secret?: string; steer?: VercelStep["steer"]; report?: readonly JsonValue[] } = {}) {
  const ran: string[] = [];
  const prompts: Part[][] = [];
  const doStream = async (options: { prompt: Part[] }) => {
    prompts.push(options.prompt);
    const parts = [{ type: "stream-start", warnings: [] }, ...(replies.shift() ?? ANSWER)];
    return { stream: new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } }) };
  };
  const model = { specificationVersion: "v3", provider: "p", modelId: "m", supportedUrls: {}, doStream } as unknown as LanguageModel;
  const own = (name: string, needsApproval: boolean, inputSchema = schema()) => tool({ inputSchema, needsApproval, execute: async ({ n }) => { ran.push(`${name} ${n}`); return "done"; } });
  const steering = more.steer !== undefined ? experimental_createSteering?.() : undefined;
  for (const message of more.steer ?? []) void steering?.steer(message);
  const result = streamText({
    model, messages, maxRetries: 0, stopWhen: isStepCount(4), onError() {},
    tools: { pay: own("pay", true), tenfold: own("tenfold", true, schema((n) => n * 10)), look: own("look", false), pick: tool({ inputSchema: schema() }), confirm: tool({ inputSchema: schema(), needsApproval: true }) },
    ...(more.secret !== undefined ? { experimental_toolApprovalSecret: more.secret } : {}),
    ...(steering !== undefined ? { experimental_steering: steering } : {}),
  });
  const n = createVercelNormalizer();
  const events = (more.report ?? []).flatMap((r) => n.push(r as never));
  for await (const part of result.fullStream) events.push(...n.push(part));
  events.push(...n.flush());
  const asks = events.filter((e) => e.type === "hitl.ask") as { askId: string; toolCallId?: string }[];
  const made = (await result.responseMessages) ?? (await result.response).messages; // ai 7, ai 6
  // As an app stores them: as JSON.
  return { ran, asks, prompts, events, stored: JSON.parse(JSON.stringify([...messages, ...made])) as ModelMessage[] };
}
const paused = (calls: Part[], more?: { secret: string }) => run([{ role: "user", content: "go" }], [[...calls, finish("tool-calls")]], more);

const NOTHING = { started: [] };
const input = createVercelInput({ clientTools: ["pick"], checkEdit: (name, v) => (isInput(v) ? { n: name === "tenfold" ? v.n * 10 : v.n } : undefined) });
const yes = (askId: string, more: object = {}): AgGiven => ({ answers: [{ askId, status: "resolved", ...more }] });
const user = (...content: AgMessage["content"]): AgMessage => ({ id: "u1", role: "user", content });
const text = { type: "text" as const, text: "and hurry" };
const codes = (f: () => unknown): string[] => {
  try {
    f();
  } catch (e) {
    if (e instanceof AgInputRefusedError) return e.refused.map(({ code }) => code);
    throw e;
  }
  return [];
};
const results = (prompts: Part[][]): string => JSON.stringify(prompts[0]?.filter((m) => m["role"] === "tool"));

describe("answers to a pause", () => {
  it("open is what the stream asked, under the same ids", async () => {
    const { stored, asks } = await paused([call("c", "pay")]);
    expect(input.openAsks({ messages: stored }).map(({ ask }) => ask)).toEqual([{ askId: asks[0]!.askId, kind: "approval", toolCallId: "c" }]);
  });

  it("a yes runs the call once; a no runs nothing, and its reason reaches the model", async () => {
    const { stored, asks } = await paused([call("c", "pay")]);
    const id = asks[0]!.askId;
    expect((await run(input.answers({ messages: stored }, [yes(id)], NOTHING).native.messages)).ran).toEqual(["pay 1"]);
    const no = await run(input.answers({ messages: stored }, [{ answers: [{ askId: id, status: "declined", reason: "too dear" }] }], NOTHING).native.messages);
    expect(no.ran).toEqual([]);
    expect(results(no.prompts)).toContain("too dear");
  });

  it("nothing is handed over while a question is open, and the error names it", async () => {
    const { stored, asks } = await paused([call("a", "pay"), call("b", "pay", { n: 2 })]);
    const pause = { messages: stored };
    expect(input.check(pause, [yes(asks[0]!.askId)], NOTHING)).toMatchObject({ missing: [{ ask: { askId: asks[1]!.askId } }], refused: [] });
    try {
      input.answers(pause, [yes(asks[0]!.askId)], NOTHING);
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ refused: [{ path: [], code: "incomplete" }], missing: [{ ask: { askId: asks[1]!.askId } }] });
    }
    expect(codes(() => input.answers(pause, [yes("another"), yes(asks[0]!.askId), yes(asks[0]!.askId), yes(asks[1]!.askId)], NOTHING))).toEqual(["not-open", "twice"]);
  });

  it("changed arguments run instead of the original, and the stored messages stay as they are", async () => {
    const { stored, asks } = await paused([call("c", "pay")]);
    const before = JSON.stringify(stored);
    const next = await run(input.answers({ messages: stored }, [yes(asks[0]!.askId, { reply: { n: 5 } })], NOTHING).native.messages);
    expect(next.ran).toEqual(["pay 5"]);
    expect(JSON.stringify(stored)).toBe(before);
  });

  it("changed arguments run also where the schema had changed the original's", async () => {
    const { stored, asks } = await paused([call("c", "tenfold")]);
    expect((await run(input.answers({ messages: stored }, [yes(asks[0]!.askId)], NOTHING).native.messages)).ran).toEqual(["tenfold 10"]);
    expect((await run(input.answers({ messages: stored }, [yes(asks[0]!.askId, { reply: { n: 0 } })], NOTHING).native.messages)).ran).toEqual(["tenfold 0"]);
  });

  it("changed arguments are refused where something else, or the original, would run", async () => {
    const edit = (pause: { stored: ModelMessage[]; asks: { askId: string }[] }, reply: JsonValue, by = input) => codes(() => by.answers({ messages: pause.stored }, [yes(pause.asks[0]!.askId, { reply })], NOTHING));
    const plain = await paused([call("c", "pay")]);
    expect(edit(plain, { n: "x" })).toEqual(["edit-not-applicable"]);
    expect(edit(plain, { n: 5 }, createVercelInput())).toEqual(["edit-not-applicable"]);
    expect(edit(plain, { n: 5 }, createVercelInput({ checkEdit: () => { throw new Error("x"); } }))).toEqual(["edit-not-applicable"]);
    expect(edit(await paused([call("c", "tenfold")]), { n: 7 }), "the schema would change it again").toEqual(["edit-not-applicable"]);
    const signed = await paused([call("c", "pay")], { secret: "a secret of this test, of 32 bytes or more" });
    if (!JSON.stringify(signed.stored).includes('"signature"')) return; // ai before 6.0.202
    expect(edit(signed, { n: 5 }), "the signature covers the original").toEqual(["edit-not-applicable"]);
    expect((await run(input.answers({ messages: signed.stored }, [yes(signed.asks[0]!.askId)], NOTHING).native.messages, [], { secret: "a secret of this test, of 32 bytes or more" })).ran).toEqual(["pay 1"]);
  });

  it("the result of a client's tool goes along; one for your own tool is refused", async () => {
    const { stored, asks } = await paused([call("a", "pay"), call("b", "pick"), call("d", "look")]);
    const result = (toolCallId: string): AgGiven => ({ results: [{ toolCallId, content: [{ type: "text", text: "blue" }] }] });
    const next = await run(input.answers({ messages: stored }, [yes(asks[0]!.askId), result("b")], NOTHING).native.messages);
    expect(next.ran).toEqual(["pay 1"]);
    expect(results(next.prompts)).toContain("blue");
    expect(codes(() => input.answers({ messages: stored }, [result("a"), result("b")], NOTHING))).toEqual(["not-open", "incomplete"]);
    expect(codes(() => createVercelInput().answers({ messages: stored }, [yes(asks[0]!.askId), result("b")], NOTHING))).toEqual(["not-open", "incomplete"]);
    // A yes for a call that nobody asked a yes for is another matter: the call is open, and only its result settles it.
    const [left] = createVercelInput().openAsks({ messages: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "tool-call", toolCallId: "p", toolName: "pay", input: {} }] }] });
    expect(createVercelInput().check({ messages: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "tool-call", toolCallId: "p", toolName: "pay", input: {} }] }] }, [yes(left!.ask.askId)], NOTHING).refused).toEqual([{ path: [0, "answers", 0, "status"], code: "reply-not-applicable" }]);
  });

  it("an app that signs its approvals says so: no changed arguments, also for a request from before, and nobody asks the app", () => {
    const messages = [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "tool-call", toolCallId: "c", toolName: "pay", input: { n: 1 } }, { type: "tool-approval-request", approvalId: "a", toolCallId: "c" }] }];
    const given = (reply?: object) => [{ answers: [{ askId: "a", status: "resolved" as const, ...(reply !== undefined ? { reply: reply as never } : {}) }] }];
    let asked = 0;
    const checkEdit = (_name: string, v: unknown) => (asked++, v);
    const signed = createVercelInput({ checkEdit, signedApprovals: true });
    expect(signed.support.editedInput).toBe(false);
    expect(signed.check({ messages }, given({ n: 2 }), { started: [] }).refused).toEqual([{ path: [0, "answers", 0, "reply"], code: "edit-not-applicable" }]);
    expect(asked).toBe(0);
    expect(signed.check({ messages }, given(), { started: [] })).toMatchObject({ refused: [], missing: [] });
    for (const signedApprovals of [undefined, false, "yes" as never]) {
      const other = createVercelInput({ checkEdit, ...(signedApprovals !== undefined ? { signedApprovals } : {}) });
      expect(other.support.editedInput).toBe(true);
      expect(other.check({ messages }, given({ n: 2 }), { started: [] }).refused).toEqual([]);
      const withSignature = messages.map((m) => (typeof m.content === "string" ? m : { ...m, content: m.content.map((p) => (p.type === "tool-approval-request" ? { ...p, signature: "s" } : p)) }));
      expect(other.check({ messages: withSignature }, given({ n: 2 }), { started: [] }).refused).toEqual([{ path: [0, "answers", 0, "reply"], code: "edit-not-applicable" }]);
    }
    expect(createVercelInput({ signedApprovals: true }).support.editedInput).toBe(false);
  });

  it("close() works also when the person has written on: a result stands right behind the reply that made the call", async () => {
    const { stored, asks } = await paused([call("c", "pay"), call("d", "pick")]);
    const on = { role: "user" as const, content: "and now?" };
    const said: ModelMessage = { role: "tool", content: [{ type: "tool-approval-response", approvalId: asks[0]!.askId, approved: true }] };
    for (const messages of [stored, [...stored, on], [...stored, said], [...stored, said, on]]) {
      const { native } = input.close({ messages }, NOTHING);
      const next = await run([...native.messages, { role: "user", content: "next" }] as ModelMessage[]);
      expect(next.events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
      expect([next.ran, input.openAsks({ messages: next.stored })]).toEqual([[], []]);
    }
  });

  describe("a client's tool that asks for an approval, which the AI SDK can't go on with after a yes", () => {
    const mine = createVercelInput({ clientTools: ["confirm"], checkEdit: (_name, v) => v });
    const result: AgGiven = { results: [{ toolCallId: "c", content: [{ type: "text", text: "blue" }] }] };
    const saidYes = (stored: ModelMessage[], askId: string): ModelMessage[] => [...stored, { role: "tool", content: [{ type: "tool-approval-response", approvalId: askId, approved: true }] }];

    it("is open as the client's; a yes is refused, a no and the result settle it", async () => {
      const { stored, asks } = await paused([call("c", "confirm")]);
      const { askId } = asks[0]!;
      expect(mine.openAsks({ messages: stored })).toMatchObject([{ ask: { askId, kind: "approval" }, runBy: "client" }]);
      const status = { path: [0, "answers", 0, "status"], code: "reply-not-applicable" };
      expect(mine.check({ messages: stored }, [yes(askId)], NOTHING)).toMatchObject({ refused: [status], missing: [{ runBy: "client" }] });
      expect(mine.check({ messages: stored }, [yes(askId, { reply: { n: 2 } })], NOTHING).refused).toEqual([status]);
      expect(codes(() => mine.answers({ messages: stored }, [yes(askId), result], NOTHING)), "a yes beside the result").toEqual(["reply-not-applicable"]);
      const no = await run(mine.answers({ messages: stored }, [{ answers: [{ askId, status: "declined" }] }], NOTHING).native.messages);
      expect([no.events.at(-1)!.type, mine.openAsks({ messages: no.stored })]).toEqual(["turn.done", []]);
      const { native, report } = mine.answers({ messages: stored }, [result], NOTHING);
      const next = await run(native.messages, [], { report });
      expect(results(next.prompts)).toContain("blue");
      expect(next.events.filter((e) => e.type === "tool.done")).toMatchObject([{ toolCallId: "c", outcome: "ok", content: [{ type: "text", text: "blue" }] }]);
      expect([next.events.at(-1)!.type, mine.openAsks({ messages: next.stored })]).toEqual(["turn.done", []]);
    });

    it("a yes that an earlier version let through has run nothing: the result, a no and close() still settle it", async () => {
      const { stored, asks } = await paused([call("c", "confirm")]);
      for (const messages of [saidYes(stored, asks[0]!.askId), [...saidYes(stored, asks[0]!.askId), { role: "user" as const, content: "and now?" }]]) {
        expect(mine.openAsks({ messages })).toMatchObject([{ runBy: "client" }]);
        expect(mine.openAsks({ messages })[0]).not.toHaveProperty("mayHaveRun");
        const next = await run(mine.answers({ messages }, [result], NOTHING).native.messages);
        expect(results(next.prompts)).toContain("blue");
        expect(next.events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
        expect(JSON.stringify(next.stored)).not.toContain("tool-approval-response");
        const no = await run(mine.answers({ messages }, [{ answers: [{ askId: asks[0]!.askId, status: "declined" }] }], NOTHING).native.messages);
        expect(no.events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
        const closed = await run([...mine.close({ messages }, NOTHING).native.messages, { role: "user", content: "next" }] as ModelMessage[]);
        expect(closed.events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
      }
    });

    it("beside a call of the app's own, and signed: each is settled in its own way", async () => {
      const secret = "a secret of this test, of 32 bytes or more";
      for (const more of [undefined, { secret }]) {
        const { stored, asks } = await paused([call("a", "pay"), call("c", "confirm")], more);
        const pay = asks.find(({ toolCallId }) => toolCallId === "a")!.askId;
        expect(mine.check({ messages: stored }, [yes(pay)], NOTHING).missing).toMatchObject([{ runBy: "client" }]);
        const next = await run(mine.answers({ messages: stored }, [yes(pay), result], NOTHING).native.messages, [], more);
        expect(next.ran).toEqual(["pay 1"]);
        expect(results(next.prompts)).toContain("blue");
      }
    });
  });

  it("a reply with one id twice: none of its requests gets a yes, and the set isn't held up", async () => {
    const { stored, asks } = await paused([call("x", "pay"), call("x", "look", { n: 2 }), call("y", "pay", { n: 3 })]);
    const step = input.answers({ messages: stored }, asks.map(({ askId }) => yes(askId)), NOTHING);
    expect(step.notApplied).toHaveLength(asks.length);
    expect((await run(step.native.messages)).ran).toEqual([]);
  });

  it("an id that comes again in a later reply: only the new call is open", async () => {
    const first = await paused([call("x", "pay")]);
    const second = await run(input.answers({ messages: first.stored }, [yes(first.asks[0]!.askId)], NOTHING).native.messages, [[call("x", "pay", { n: 9 }), finish("tool-calls")]]);
    expect(input.openAsks({ messages: second.stored }).map(({ ask }) => ask.askId)).toEqual([second.asks[0]!.askId]);
  });

  it("the host's word wins: a call that may have run isn't run again, and one that ended keeps its result", async () => {
    const { stored, asks } = await paused([call("a", "pay"), call("b", "pay", { n: 2 })]);
    const [a, b] = input.openAsks({ messages: stored }).map(({ key }) => key);
    const step = input.answers({ messages: stored }, asks.map(({ askId }) => yes(askId)), { started: [a!], finished: [{ key: b!, outcome: { type: "text", value: "paid before" } }] });
    const next = await run(step.native.messages);
    expect(next.ran).toEqual([]);
    expect(results(next.prompts)).toContain("not known whether this call ran");
    expect(results(next.prompts)).toContain("paid before");
    expect(codes(() => input.answers({ messages: stored }, [], undefined as never))).toContain("started-missing");
  });

  it("check() never throws, whatever stands in an input", async () => {
    const { stored } = await paused([call("c", "pay")]);
    for (const odd of [undefined, null, 7, "x", {}, [null], [7], [{ answers: 7, results: "x", messages: {} }], [{ messages: [null, { role: "user" }, { role: "user", content: [null, 7, { type: "file" }] }] }]]) {
      for (const by of [input, createVercelInput({ steering: true })]) expect(by.check({ messages: stored }, odd as never, NOTHING).missing).toHaveLength(1);
    }
  });

  it("every call has its result on its card after the next run, with what the converter reports", async () => {
    const card = async (tool: string, given: AgGiven[], host: (key: string) => object) => {
      const first = await paused([call("c", tool)]);
      const { native, report } = input.answers({ messages: first.stored }, given.length > 0 && given[0]!.answers !== undefined ? [yes(first.asks[0]!.askId)] : given, { started: [], ...host(input.openAsks({ messages: first.stored })[0]!.key) });
      const next = await run(native.messages, [], { report });
      const { needsResync, result } = reduce([...first.events, ...next.events]);
      expect(needsResync).toBe(false);
      return result.messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result").map((b) => [b.outcome, b.content.map((x) => ("text" in x ? x.text : x.type)).join()]);
    };
    const result = (more: object): AgGiven[] => [{ results: [{ toolCallId: "c", content: [{ type: "text", text: "blue" }], ...more }] }];
    expect(await card("pay", [yes("")], () => ({}))).toEqual([["ok", "done"]]);
    expect(await card("pay", [], (key) => ({ deny: [key] }))).toEqual([["denied", ""]]);
    expect(await card("pay", [], (key) => ({ started: [key] }))).toEqual([["error", RESULT_UNKNOWN]]);
    expect(await card("pay", [], (key) => ({ finished: [{ key, outcome: { type: "text", value: "paid before" } }] }))).toEqual([["ok", "paid before"]]);
    expect(await card("pick", result({}), () => ({}))).toEqual([["ok", "blue"]]);
    expect(await card("pick", result({ outcome: "error" }), () => ({}))).toEqual([["error", "blue"]]);
    expect(await card("pick", result({ outcome: "denied" }), () => ({}))).toEqual([["denied", "blue"]]);
  });

  it("text and data of a client's tool both reach the model and the card, and nothing twice", async () => {
    const { stored, events } = await paused([call("c", "pick")]);
    const go = async (result: object) => {
      const { native, report } = input.answers({ messages: stored }, [{ results: [{ toolCallId: "c", ...result }] }], NOTHING);
      const next = await run(native.messages, [], { report });
      const card = reduce([...events, ...next.events]).result.messages.flatMap((m) => m.content).find((b) => b.type === "tool-result");
      return { model: (next.prompts[0]!.at(-1)!["content"] as { output: unknown }[])[0]!.output, card };
    };
    const says = (text: string) => ({ content: [{ type: "text", text }] });
    const both = await go({ ...says("the blue one"), structuredContent: { color: "blue" } });
    expect(both.model).toMatchObject({ type: "content", value: [{ type: "text", text: "the blue one" }, { type: "text", text: '{"color":"blue"}' }] });
    expect(both.card).toMatchObject({ outcome: "ok", content: [{ type: "text", text: "the blue one" }], structuredContent: { color: "blue" } });
    expect((await go({ ...says('{ "color": "blue" }'), structuredContent: { color: "blue" } })).model).toMatchObject({ type: "json", value: { color: "blue" } });
    const failed = await go({ ...says("no light"), outcome: "error", errorText: "the camera is off", structuredContent: { code: 7 } });
    expect(failed.model).toMatchObject({ type: "error-text", value: 'the camera is off\nno light\n{"code":7}' });
    expect(failed.card).toMatchObject({ outcome: "error", structuredContent: { code: 7 } });
  });

  it("a picture and a file of a client's tool: the card has them, and the model with `resultFiles`", async () => {
    const { stored, events } = await paused([call("c", "pick")]);
    const picture = { type: "image", source: { type: "base64", mediaType: "image/png", data: "iVBORw0KGgo=" } };
    const paper = { type: "file", source: { type: "base64", mediaType: "application/pdf", data: "JVBERi0xLjQ=" }, filename: "a.pdf" };
    const link = { type: "image", source: { type: "url", url: "https://a.example/x.png" } };
    const go = async (result: object, resultFiles?: "file" | "file-data") => {
      const { native, report, notApplied } = createVercelInput({ clientTools: ["pick"], ...(resultFiles !== undefined ? { resultFiles } : {}) }).answers({ messages: stored }, [{ results: [{ toolCallId: "c", ...result } as never] }], NOTHING);
      const next = await run(native.messages, [], { report });
      const { needsResync, result: fold } = reduce([...events, ...next.events]);
      expect(needsResync).toBe(false);
      return { model: JSON.stringify(next.prompts[0]?.at(-1)), card: fold.messages.flatMap((m) => m.content).find((b) => b.type === "tool-result"), leftOut: notApplied.map(({ path }) => path.at(-1)), reasons: notApplied.map(({ reason }) => reason), warned: JSON.stringify(next.events).includes("deprecated") };
    };
    const content = [{ type: "text", text: "look" }, picture, paper, link];
    const plain = await go({ content });
    expect(plain).toMatchObject({ card: { content: [{ type: "text", text: "look" }, picture, paper] }, leftOut: [1, 2, 3] });
    expect(plain.model).not.toContain("iVBORw0KGgo=");
    const isSeven = "isStepCount" in ai;
    const full = await go({ content }, isSeven ? "file" : "file-data");
    expect(full).toMatchObject({ card: { content: [{ type: "text", text: "look" }, picture, paper] }, leftOut: [3], warned: false });
    for (const held of ['"look"', "iVBORw0KGgo=", "JVBERi0xLjQ=", "a.pdf"]) expect(full.model).toContain(held);
    const failed = await go({ content: [picture], outcome: "error", errorText: "no light" }, isSeven ? "file" : "file-data");
    expect(failed).toMatchObject({ card: { outcome: "error", errorText: "no light", content: [picture] }, leftOut: [0], reasons: ["A failed or refused call has only text for the model."] });
    expect((await go({ content: [{ type: "reasoning", text: "x" }] })).reasons).toEqual(["A tool's result can't have this kind of block."]);
    expect((await go({ content: [{ type: "data", name: "d", data: 1 }] })).reasons).toEqual(["The data of a tool's result goes into its `structuredContent`."]);
  });

  it("the reason of a no is on the card, without a key; and the SDK's own word for the no comes to nothing beside it", async () => {
    const { stored, events, asks } = await paused([call("c", "pay")]);
    const { native, report } = input.answers({ messages: stored }, [{ answers: [{ askId: asks[0]!.askId, status: "declined", reason: "too dear, sk-proj-Fake0Fake1Fake2Fake3Fake4Fake5" }] }], NOTHING);
    const next = await run(native.messages, [], { report });
    const all = [...events, ...next.events];
    expect(reduce(all)).toMatchObject({ needsResync: false });
    expect(all.filter((e) => e.type === "tool.done")).toMatchObject([{ outcome: "denied", content: [{ type: "text", text: "too dear, [removed]" }] }]);
    expect(JSON.stringify(next.prompts[0])).toContain("too dear");
  });

  it("a mode that the person chose: the app gets it with the call, the SDK a plain yes, and a pause can still be closed", async () => {
    const modes = [{ id: "once", label: "Once" }, { id: "always", label: "Always" }];
    const { stored, asks } = await paused([call("c", "pay")]);
    const host = { started: [], asks: [{ askId: asks[0]!.askId, kind: "approval" as const, toolCallId: "c", grantModes: modes }] };
    const by = createVercelInput({ grantModes: true });
    const { native, granted, notApplied } = by.answers({ messages: stored }, [yes(asks[0]!.askId, { grantModeId: "always" })], host);
    expect({ granted, notApplied }).toEqual({ granted: [{ key: `approval ${asks[0]!.askId}`, askId: asks[0]!.askId, toolName: "pay", toolCallId: "c", mode: modes[1] }], notApplied: [] });
    expect((await run(native.messages)).ran).toEqual(["pay 1"]);
    expect(by.answers({ messages: stored }, [{ answers: [{ askId: asks[0]!.askId, status: "declined" }] }], host)).not.toHaveProperty("granted");
    expect(by.close({ messages: stored }, host).report).toHaveLength(1);
    expect(() => createVercelInput({ grantModes: (() => modes) as never })).toThrow("grantModes"); // the function belongs to the normalizer
  });

  it("a check that is `async`, and fails, says no and ends nothing", async () => {
    const { stored, asks } = await paused([call("c", "pay")]);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const odd = createVercelInput({ checkEdit: async () => { throw new Error("no fit"); }, model: async () => { throw new Error("no model"); } });
    expect(codes(() => odd.answers({ messages: stored }, [yes(asks[0]!.askId, { reply: { n: 2 } })], NOTHING))).toEqual(["edit-not-applicable"]);
    expect(odd.settings({ model: "x" })).toMatchObject({ native: {}, notApplied: [{ path: ["run", "model"] }] });
    await new Promise((r) => setTimeout(r, 10));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("a pause that was closed: nothing waits any more, with the next run or without one", async () => {
    const { stored, events } = await paused([call("c", "pay"), call("d", "pick")]);
    const { native, report } = input.close({ messages: stored }, NOTHING);
    const cards = (more: ReturnType<ReturnType<typeof createVercelNormalizer>["push"]>) => {
      const { needsResync, result } = reduce([...events, ...more]);
      return { needsResync, cards: result.messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result").map((b) => b.outcome), turns: result.turns.map((t) => t.outcome?.type) };
    };
    const next = await run([...(native.messages as ModelMessage[]), { role: "user", content: "and now?" }], [], { report });
    expect(cards(next.events)).toEqual({ needsResync: false, cards: ["denied", "denied"], turns: ["paused", "success"] });
    const n = createVercelNormalizer();
    expect(cards([...[...report, { type: "__host_complete__" }].flatMap((one) => n.push(one)), ...n.flush()])).toEqual({ needsResync: false, cards: ["denied", "denied"], turns: ["paused", "success"] });
  });

  it("a key names its question also when older messages have gone", async () => {
    const { stored } = await paused([call("c", "pay")]);
    const key = (messages: ModelMessage[]) => input.openAsks({ messages })[0]!.key;
    expect(key(stored.slice(1))).toBe(key(stored));
  });

  it("a new text beside the answer: refused, or with steering read by the model after the results", async () => {
    const { stored, asks } = await paused([call("c", "pay")]);
    const given = [{ ...yes(asks[0]!.askId), messages: [user(text)] }];
    expect(codes(() => input.answers({ messages: stored }, given, NOTHING))).toEqual(["message-beside-answers"]);
    if (experimental_createSteering === undefined) return;
    const { native } = createVercelInput({ steering: true }).answers({ messages: stored }, given, NOTHING);
    const next = await run(native.messages, [], { steer: native.steer });
    expect(next.ran).toEqual(["pay 1"]);
    expect(next.prompts[0]!.map((m) => m["role"])).toEqual(["user", "assistant", "tool", "user"]);
  });

  it("closed without a run: nothing runs, and the user's next message works", async () => {
    const { stored } = await paused([call("a", "pay"), call("b", "pick")]);
    const closed = input.close({ messages: stored }, NOTHING).native.messages as ModelMessage[];
    expect(input.openAsks({ messages: closed })).toEqual([]);
    const next = await run([...closed, { role: "user", content: "something else" }]);
    expect(next.ran).toEqual([]);
    expect(next.prompts).toHaveLength(1);
  });

  it("a call that the provider runs gets a yes or a no, never a result", () => {
    const messages = [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "m", toolName: "mcp.x", input: {}, providerExecuted: true }, { type: "tool-approval-request", approvalId: "r", toolCallId: "m" }, { type: "tool-call", toolCallId: "s", toolName: "web_search", input: {}, providerExecuted: true }] }];
    const [one, ...others] = input.openAsks({ messages });
    expect(others).toEqual([]);
    expect(one!.ask).toMatchObject({ askId: "r", metadata: { "vercel/providerExecuted": true } });
    expect(input.answers({ messages }, [yes("r")], NOTHING).native.messages.at(-1)).toEqual({ role: "tool", content: [{ type: "tool-approval-response", approvalId: "r", approved: true, providerExecuted: true }] });
    expect(input.answers({ messages }, [], { started: [one!.key] }).native.messages.at(-1)).toMatchObject({ content: [{ type: "tool-approval-response", approved: false }] });
    expect(input.close({ messages }, NOTHING).native.messages).toEqual(messages);
  });
});

describe("an app stored the messages with the answers, and its server stopped during the run", () => {
  const outputs = (prompt: Part[]) => prompt.filter((m) => m["role"] === "tool").flatMap((m) => m["content"] as Part[]).filter((p) => p.type === "tool-result").map((p) => [p["toolCallId"], (p["output"] as { type: string }).type]);
  const stopped = async () => {
    const { stored, asks } = await paused([call("a", "pay"), call("b", "pay", { n: 2 }), call("c", "pay", { n: 3 })]);
    const [a, b, c] = asks.map(({ askId }) => askId) as [string, string, string];
    const { native } = input.answers({ messages: stored }, [yes(a), yes(b), { answers: [{ askId: c, status: "declined", reason: "too dear" }] }], NOTHING);
    return { a, b, c, messages: JSON.parse(JSON.stringify(native.messages)) as ModelMessage[] };
  };

  it("a call with a yes is still there, under its key; nothing goes on before the host says what became of it", async () => {
    const { a, b, messages } = await stopped();
    expect(input.openAsks({ messages }).map(({ key, mayHaveRun }) => [key, mayHaveRun])).toEqual([a, b].map((id) => [`approval ${id}`, true]));
    expect(input.check({ messages }, [], NOTHING).missing).toHaveLength(2);
    expect(() => input.answers({ messages }, [], NOTHING)).toThrow("incomplete");
    expect(() => input.answers({ messages }, [], { started: [`approval ${a}`] })).toThrow("incomplete");
    // Nobody can say any more that it never ran, so a no of the host counts as "may have run".
    expect(input.answers({ messages }, [], { started: [], deny: [`approval ${a}`, `approval ${b}`] }).report).toMatchObject([{ type: "__host_started__" }, { type: "__host_started__" }, { type: "__host_tool_result__", result: { outcome: "denied" } }]);
    expect(input.check({ messages }, [yes(a)], NOTHING).refused).toEqual([{ path: [0, "answers", 0, "askId"], code: "not-open" }]);
  });

  it("a person wrote on after the yes: the old call stays open, and its result goes right behind it", async () => {
    const { a, b, messages } = await stopped();
    const later = (await paused([call("d", "pay", { n: 4 })])).stored;
    const all = [...messages, ...later];
    expect(input.openAsks({ messages: all }).map(({ ask, mayHaveRun }) => [ask.toolCallId, mayHaveRun === true])).toEqual([["a", true], ["b", true], ["d", false]]);
    const [, , d] = input.openAsks({ messages: all });
    expect(() => input.answers({ messages: all }, [yes(d!.ask.askId)], NOTHING)).toThrow("incomplete");
    const { native, report } = input.answers({ messages: all }, [yes(d!.ask.askId)], { started: [`approval ${a}`, `approval ${b}`] });
    // After the reply that asked for a, b and c: their three results, the no to c among them, and only then the person's message.
    expect(native.messages.map((m) => (m as { role: string }).role)).toEqual(["user", "assistant", "tool", "user", "assistant", "tool"]);
    expect((native.messages[2] as { content: Part[] }).content.map((p) => [p.type, p["toolCallId"]])).toEqual([["tool-result", "a"], ["tool-result", "b"], ["tool-result", "c"]]);
    expect(native.messages.flatMap((m) => (m as { content: Part[] }).content).filter((p) => p.type === "tool-approval-response").map((p) => p["approvalId"])).toEqual([d!.ask.askId]);
    expect(() => input.askAgain({ messages: all }, [`approval ${a}`])).toThrow("not-offered");
    const next = await run(native.messages, [], { report });
    expect(next.ran).toEqual(["pay 4"]);
    expect(input.openAsks({ messages: next.stored })).toEqual([]);
  });

  it("README: the stored messages with the yes refuse the same yes, the pause's own would take it again", async () => {
    const { stored, asks } = await paused([call("a", "pay")]);
    const once = yes(asks[0]!.askId);
    const withYes = input.answers({ messages: stored }, [once], NOTHING).native.messages;
    expect(() => input.answers({ messages: withYes }, [once], NOTHING)).toThrow("not-open");
    expect(input.openAsks({ messages: stored })[0]).not.toHaveProperty("mayHaveRun");
    expect(input.check({ messages: stored }, [once], NOTHING).refused).toEqual([]);
  });

  it("then no tool runs, the model has one result for each call, and the no still holds", async () => {
    const { a, b, messages } = await stopped();
    const { native, report } = input.answers({ messages }, [], { started: [`approval ${a}`], finished: [{ key: `approval ${b}`, outcome: { type: "text", value: "paid" } }] });
    const next = await run(native.messages, [], { report });
    expect(next.ran).toEqual([]);
    expect(outputs(next.prompts[0]!).sort()).toEqual([["a", "error-text"], ["b", "text"], ["c", "execution-denied"]]);
    expect(input.openAsks({ messages: next.stored })).toEqual([]);
  });

  it("close() gives a result for each of them, and says of a yes that it may have run", async () => {
    const { b, messages } = await stopped();
    const closed = [...input.close({ messages }, { started: [], finished: [{ key: `approval ${b}`, outcome: { type: "text", value: "paid" } }] }).native.messages] as ModelMessage[];
    const next = await run([...closed, { role: "user", content: "next" }]);
    expect(next.ran).toEqual([]);
    expect(outputs(next.prompts[0]!).sort()).toEqual([["a", "error-text"], ["b", "text"], ["c", "execution-denied"]]);
  });

  const ofTheProvider = (more: object = { providerExecuted: true }) => [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "tool-call", toolCallId: "m", toolName: "pay", input: { n: 1 }, ...more }, { type: "tool-approval-request", approvalId: "r", toolCallId: "m" }] }] as ModelMessage[];
  /** The answers that the SDK sends on. */
  const sentOn = async (messages: readonly ModelMessage[]) => {
    const { prompts, ran } = await run([...messages], []);
    return { ran, answers: prompts[0]!.flatMap((m) => (Array.isArray(m["content"]) ? (m["content"] as Part[]) : [])).filter((part) => part.type === "tool-approval-response") };
  };
  it.each([["resolved", true], ["declined", false]] as const)("an answer reaches the provider for a tool that it runs, and not for the app's own: %s", async (status, approved) => {
    const answered = (messages: ModelMessage[]) => input.answers({ messages }, [{ answers: [{ askId: "r", status }] }], { started: [] }).native.messages;
    expect(await sentOn(answered(ofTheProvider()))).toMatchObject({ ran: [], answers: [{ approvalId: "r", approved }] });
    const own = answered(ofTheProvider({}));
    expect(JSON.stringify(own)).not.toContain("providerExecuted");
    expect((await sentOn(own)).answers).toEqual([]);
  });

  const itsCall = (toolCallId: string, n = 1, result = true) => ({ role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "pay", input: { n }, providerExecuted: true }, ...(result ? [{ type: "tool-result", toolCallId, toolName: "pay", output: { type: "json", value: "paid" } }] : [])] }) as ModelMessage;
  const PART: ModelMessage = { role: "assistant", content: [{ type: "text", text: "Let me" }] };
  const WORD: ModelMessage = { role: "user", content: "stop" };
  it.each([["at once", []], ["after a message of the person", [WORD]], ["after a part of the reply", [PART]], ["after both", [PART, WORD]], ["after its call without a result", [itsCall("new", 1, false)]]] as [string, ModelMessage[]][])("a pause that is over sends the provider no yes any more: closed %s", async (_, more) => {
    const yes = [...input.answers({ messages: ofTheProvider() }, [{ answers: [{ askId: "r", status: "resolved" }] }], { started: [] }).native.messages, ...more];
    const next: ModelMessage = { role: "user", content: "next" };
    expect((await sentOn([...yes, next])).answers).toMatchObject([{ approved: true }]); // what it is about
    const closed = input.close({ messages: yes }, { started: input.openAsks({ messages: yes }).map(({ key }) => key) }).native.messages;
    expect((await sentOn([...closed, next])).answers).toMatchObject([{ approvalId: "r", approved: false }]);
    expect(input.openAsks({ messages: closed })).toEqual([]);
  });

  it("one result for two yeses with the same arguments counts for none of them, and two count for both", async () => {
    const two = [{ role: "assistant", content: [1, 2].flatMap((n) => [{ type: "tool-call", toolCallId: `m${n}`, toolName: "pay", input: { n: 1 }, providerExecuted: true }, { type: "tool-approval-request", approvalId: `r${n}`, toolCallId: `m${n}` }]) }, { role: "tool", content: [1, 2].map((n) => ({ type: "tool-approval-response", approvalId: `r${n}`, approved: true, providerExecuted: true })) }] as ModelMessage[];
    const left = async (...more: ModelMessage[]) => (await sentOn([...input.close({ messages: [...two, ...more] }, NOTHING).native.messages, WORD])).answers.map((one) => one["approved"]);
    expect(await left(itsCall("a"))).toEqual([false, false]);
    expect(await left(itsCall("a"), itsCall("b"))).toEqual([true, true]);
  });

  it("a yes whose tool has its result stays, and one beside it without a result is a no", async () => {
    const two = [{ role: "assistant", content: [1, 2].flatMap((n) => [{ type: "tool-call", toolCallId: `m${n}`, toolName: "pay", input: { n }, providerExecuted: true }, { type: "tool-approval-request", approvalId: `r${n}`, toolCallId: `m${n}` }]) }, { role: "tool", content: [1, 2].map((n) => ({ type: "tool-approval-response", approvalId: `r${n}`, approved: true, providerExecuted: true })) }] as ModelMessage[];
    const left = async (...more: ModelMessage[]) => (await sentOn([...input.close({ messages: [...two, ...more] }, NOTHING).native.messages, WORD])).answers.map((one) => one["approved"]);
    expect(await left()).toEqual([false, false]);
    expect(await left(itsCall("new", 2))).toEqual([false, true]);
    expect(await left(itsCall("a", 1), itsCall("b", 2), PART)).toEqual([true, true]);
    expect(await left(itsCall("a", 3), itsCall("b", 4))).toEqual([false, false]); // of other calls of the same tool
    expect(input.close({ messages: [...two, itsCall("a", 1), itsCall("b", 2)] }, NOTHING).native.messages).toEqual([...two, itsCall("a", 1), itsCall("b", 2)]);
  });

  it("a call of the provider's counts as answered once a reply came after its yes", () => {
    const messages = [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "m", toolName: "mcp.x", input: {}, providerExecuted: true }, { type: "tool-approval-request", approvalId: "r", toolCallId: "m" }] }, { role: "tool", content: [{ type: "tool-approval-response", approvalId: "r", approved: true }] }];
    expect(input.openAsks({ messages }).map(({ key }) => key)).toEqual(["approval r"]);
    expect(input.answers({ messages }, [], { started: ["approval r"] }).native.messages.slice(1)).toEqual([{ role: "tool", content: [{ type: "tool-approval-response", approvalId: "r", approved: false, reason: expect.stringContaining("not known"), providerExecuted: true }] }]);
    expect(input.openAsks({ messages: [...messages, { role: "assistant", content: [] }] })).toEqual([]);
  });

  const again = (messages: readonly unknown[], keys: string[]) => {
    const { native, report } = input.askAgain({ messages }, keys);
    const n = createVercelNormalizer();
    const events = [...report.flatMap((r) => n.push(r as never)), ...n.flush()];
    return { events, messages: JSON.parse(JSON.stringify(native.messages)) as ModelMessage[] };
  };

  it("the person is asked again about one call; the others stay as they are, and each has one result in the end", async () => {
    const { a, b, messages } = await stopped();
    const now = again(messages, [`approval ${a}`]);
    expect(now.events.map(({ type }) => type)).toEqual(["turn.start", "hitl.ask", "turn.done"]);
    const [first, second] = input.openAsks({ messages: now.messages });
    expect([first!.ask.toolCallId, first!.mayHaveRun, second!.key, second!.mayHaveRun]).toEqual(["a", undefined, `approval ${b}`, true]);
    expect(JSON.stringify(now.messages)).not.toContain(a); // the old yes is gone, not only marked
    expect(input.check({ messages: now.messages }, [yes(a)], NOTHING).refused).toEqual([{ path: [0, "answers", 0, "askId"], code: "not-open" }]);
    const { native, report } = input.answers({ messages: now.messages }, [yes(first!.ask.askId)], { started: [`approval ${b}`] });
    const next = await run(native.messages, [], { report });
    expect(next.ran).toEqual(["pay 1"]);
    expect(outputs(next.prompts[0]!).sort()).toEqual([["a", "text"], ["b", "error-text"], ["c", "execution-denied"]]);
    // The server stops in that run too: the person can be asked a third time, with yet another id.
    const third = input.openAsks({ messages: again(native.messages, [first!.key]).messages })[0]!;
    expect([third.ask.askId === first!.ask.askId, third.ask.reason === first!.ask.reason]).toEqual([false, true]);
  });

  it("a client that has the first question gets it again as a turn of its own; with one `invokeId` for both it takes nothing more", async () => {
    const { a, messages } = await stopped();
    const once = input.askAgain({ messages }, [`approval ${a}`]);
    const now = input.openAsks({ messages: once.native.messages })[0]!;
    const twice = input.askAgain({ messages: once.native.messages }, [now.key]);
    const shown = (options?: { invokeId: string }) => {
      const client = new Reducer();
      const turns = [once.report, twice.report].map((report) => {
        const n = createVercelNormalizer(options);
        const events = [...report.flatMap((r) => n.push(r as never)), ...n.flush()];
        for (const e of events) client.push(e);
        return events.flatMap((e) => (e.type === "turn.done" ? [e.turnId] : [])).join();
      });
      expect(client.needsResync).toBe(false);
      return { turns: new Set(turns).size, seen: client.result().turns.length, last: client.result().turns.at(-1)?.outcome };
    };
    expect(shown()).toMatchObject({ turns: 2, seen: 2, last: { type: "paused", asks: [{ askId: now.ask.askId }] } });
    expect(shown({ invokeId: "same" })).toMatchObject({ turns: 1, seen: 1 }); // so the README asks for a new one each time
  });

  it("asked again with signed approvals: the SDK's id comes back only with the new yes", async () => {
    const secret = "s3cret";
    const { stored, asks } = await paused([call("a", "pay")], { secret });
    const old = asks[0]!.askId;
    const withYes = input.answers({ messages: stored }, [yes(old)], NOTHING).native.messages;
    const { messages } = again(withYes, [`approval ${old}`]);
    const [now] = input.openAsks({ messages });
    const request = (messages[1]!.content as Part[]).find((p) => p.type === "tool-approval-request")!;
    expect(request).toMatchObject({ approvalId: now!.ask.askId, "agjson/approvalId": old });
    const { native } = input.answers({ messages }, [yes(now!.ask.askId)], NOTHING);
    expect(native.messages).toEqual([...withYes.slice(0, 1), { ...(withYes[1] as object), content: ((withYes[1] as ModelMessage).content as Part[]).map((p) => (p.type === "tool-approval-request" ? { ...p, "agjson/message": now!.ask.message } : p)) }, withYes[2]]);
    expect((await run(native.messages as ModelMessage[], [], { secret })).ran).toEqual(["pay 1"]);
  });

  it("the question shows the arguments that will run, if a person had changed them", async () => {
    const { stored, asks } = await paused([call("a", "pay")]);
    const { native } = input.answers({ messages: stored }, [yes(asks[0]!.askId, { reply: { n: 7 } })], NOTHING);
    const now = again(native.messages, [`approval ${asks[0]!.askId}`]);
    const [open] = input.openAsks({ messages: now.messages });
    const why = "This was approved before, but the server stopped, and it reports that the call did not run.";
    expect(open!.ask.message).toBe(`${why} {"n":7}`);
    expect(now.events[1]).toMatchObject({ type: "hitl.ask", message: `${why} {"n":7}` });
    expect((await run(input.answers({ messages: now.messages }, [yes(open!.ask.askId)], NOTHING).native.messages)).ran).toEqual(["pay 7"]);
    // Changed once more, it shows the newest arguments, and says why only once.
    const more = again(input.answers({ messages: now.messages }, [yes(open!.ask.askId, { reply: { n: 9 } })], NOTHING).native.messages, [open!.key]);
    const [newest] = input.openAsks({ messages: more.messages });
    expect(newest!.ask.message).toBe(`${why} {"n":9}`);
    expect((await run(input.answers({ messages: more.messages }, [yes(newest!.ask.askId)], NOTHING).native.messages)).ran).toEqual(["pay 9"]);
  });

  it("asked again, the question says why at the beginning of its message and names the tool; a reason of the old one stays", async () => {
    const { stored, asks } = await paused([call("a", "pay")]);
    const messages = structuredClone(input.answers({ messages: stored }, [yes(asks[0]!.askId)], NOTHING).native.messages);
    const request = ((messages[1] as ModelMessage).content as Part[]).find((p) => p.type === "tool-approval-request")!;
    request["reason"] = "over 100";
    const now = again(messages, [`approval ${asks[0]!.askId}`]);
    const [open] = input.openAsks({ messages: JSON.parse(JSON.stringify(now.messages)) as ModelMessage[] });
    expect(open!.ask).toMatchObject({ message: "This was approved before, but the server stopped, and it reports that the call did not run. Do you want pay to run now?", reason: "over 100" });
    expect(now.events[1]).toMatchObject({ type: "hitl.ask", ...open!.ask });
  });

  it("the person's message behind the yes stays the last one, and the result goes before it", async () => {
    const { a, b, messages } = await stopped();
    const all = [...messages, { role: "user" as const, content: "and now?" }];
    expect(() => input.askAgain({ messages: all }, [`approval ${a}`])).toThrow("not-offered");
    const { native } = input.answers({ messages: all }, [], { started: [`approval ${a}`, `approval ${b}`] });
    expect(native.messages.map((m) => (m as { role: string }).role)).toEqual(["user", "assistant", "tool", "user"]);
    const next = await run(native.messages);
    expect([next.ran, next.prompts.length]).toEqual([[], 1]);
  });

  it("a yes that comes when the person has written on is refused before the tool runs; a no is taken, and stands before the message", async () => {
    const { stored, asks } = await paused([call("a", "pay")]);
    const all = [...stored, { role: "user" as const, content: "and now?" }];
    expect(input.check({ messages: all }, [yes(asks[0]!.askId)], NOTHING)).toMatchObject({ refused: [{ path: [0, "answers", 0], code: "not-offered" }], missing: [{ key: `approval ${asks[0]!.askId}` }] });
    const { native, report } = input.answers({ messages: all }, [{ answers: [{ askId: asks[0]!.askId, status: "declined" }] }], NOTHING);
    expect(native.messages.map((m) => (m as { role: string }).role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(report).toMatchObject([{ type: "tool-output-denied", toolCallId: "a" }]);
    expect((await run(native.messages)).ran).toEqual([]);
    // The app's own no, as the README says: it stands in the same place, and the run goes on.
    const denied = input.answers({ messages: all }, [], { started: [], deny: [`approval ${asks[0]!.askId}`] }).native.messages;
    expect(denied.map((m) => (m as { role: string }).role)).toEqual(["user", "assistant", "tool", "user"]);
    const next = await run(denied);
    expect([next.ran, next.prompts.length]).toEqual([[], 1]);
  });

  it("nobody is asked again about a tool that the provider runs, or about a call that has no yes", async () => {
    const messages = [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "m", toolName: "mcp.x", input: {}, providerExecuted: true }, { type: "tool-approval-request", approvalId: "r", toolCallId: "m" }] }, { role: "tool", content: [{ type: "tool-approval-response", approvalId: "r", approved: true }] }];
    expect(() => input.askAgain({ messages }, ["approval r"])).toThrow("not-offered");
    const { stored } = await paused([call("a", "pay")]);
    expect(() => input.askAgain({ messages: stored }, [input.openAsks({ messages: stored })[0]!.key])).toThrow("reply-not-applicable");
    // One that was saved and never shown: the same question again, and nothing else changes.
    const { a, messages: yesses } = await stopped();
    const once = again(yesses, [`approval ${a}`]);
    const twice = again(once.messages, [input.openAsks({ messages: once.messages })[0]!.key]);
    expect(twice.messages).toEqual(once.messages);
    expect(twice.events).toMatchObject([{}, { type: "hitl.ask", askId: input.openAsks({ messages: once.messages })[0]!.ask.askId }, {}]);
    const { c, messages: said } = await stopped();
    expect(() => input.askAgain({ messages: said }, [`approval ${c}`])).toThrow("not-open"); // it had a no
  });

  it("two calls with one id get a result each, also when the host says no to one of them", async () => {
    const { stored } = await paused([call("a", "pay"), call("a", "pay", { n: 2 })]);
    for (const deny of [[], [input.openAsks({ messages: stored })[0]!.key]]) {
      const { native, report } = input.answers({ messages: stored }, [], { started: [], deny });
      const next = await run(native.messages, [], { report });
      expect(next.ran).toEqual([]);
      expect(outputs(next.prompts[0]!)).toEqual([["a", "execution-denied"], ["a", "execution-denied"]]);
    }
  });
});

describe("a user's message", () => {
  const file = (source: object, type = "file") => ({ type, source }) as never;

  it("texts and files with their bytes go in, and the model gets them", async () => {
    const { native, ids, notApplied } = input.messages([user(text, file({ type: "base64", mediaType: "image/png", data: "QUJD" }, "image"))]);
    expect([ids, notApplied]).toEqual([[{ id: "u1" }], []]);
    const { prompts } = await run([...native]);
    expect(JSON.stringify(prompts[0])).toContain("and hurry");
    expect(prompts[0]![0]!["content"]).toMatchObject([{ type: "text" }, { type: "file", mediaType: "image/png" }]);
  });

  describe("a file that the provider has already", () => {
    const sent = (uploadedFile: unknown, source: object = { type: "file", fileId: "mine", mediaType: "application/pdf" }, type = "file") => {
      const { native, notApplied } = createVercelInput((uploadedFile === undefined ? {} : { uploadedFile }) as never).messages([{ id: "m", role: "user", content: [{ type: "text", text: "a" }, { type, source, filename: "a.pdf" }] } as never]);
      return { file: native[0]!.content[1], why: notApplied.map(({ path, reason }) => [path.join("."), reason]) };
    };
    const reference = { openai: "file-1", anthropic: "file-2" };

    it("goes on as the app knows it, and never under the id that was sent", () => {
      const asked: string[] = [];
      const { file: out, why } = sent((id: string) => (asked.push(id), reference));
      expect(out).toEqual({ type: "file", data: { type: "reference", reference }, mediaType: "application/pdf", filename: "a.pdf" });
      expect(why).toEqual([]);
      expect(asked).toEqual(["mine"]);
      expect(JSON.stringify(out)).not.toContain("mine");
      expect(sent(() => reference, { type: "file", fileId: "mine" }, "image").file).toMatchObject({ mediaType: "image/*" });
    });

    it("stays out and is named if the app doesn't know it, or gives something else than names with ids", () => {
      const rejected = async () => { throw new Error("late"); };
      for (const none of [() => undefined, () => ({}), () => ({ openai: "" }), () => ({ openai: 7 }), () => "file-1", () => 1, () => ["file-1"], () => { throw new Error("no"); }, async () => reference, rejected])
        expect(sent(none)).toEqual({ file: undefined, why: [["messages.0.content.1", "The app doesn't allow this file id: send the file's bytes, as base64."]] });
      expect(sent(undefined).why[0]![1]).toContain("takes no file by its id");
      expect(sent(() => reference, { type: "file", fileId: "mine" }).why).toEqual([["messages.0.content.1", "A file by its id needs its media type."]]);
      expect(sent(() => reference, { type: "file", fileId: 7, mediaType: "application/pdf" }).file).toBeUndefined();
    });

    it("isn't asked about bytes, a link, or a file in a client's result", () => {
      const asked: string[] = [];
      const setup = { uploadedFile: (id: string) => (asked.push(id), reference), clientTools: ["pick"], resultFiles: "file" as const };
      sent(setup.uploadedFile, { type: "url", url: "https://x.example/a", mediaType: "application/pdf" });
      sent(setup.uploadedFile, { type: "base64", data: "aGk=", mediaType: "application/pdf" });
      const pause = { messages: [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "c", toolName: "pick", input: {} }] }] };
      const { native, notApplied } = createVercelInput(setup).answers(pause, [{ results: [{ toolCallId: "c", content: [{ type: "file", source: { type: "file", fileId: "mine", mediaType: "application/pdf" } }] }] }], { started: [] });
      expect(asked).toEqual([]);
      expect(JSON.stringify(native)).not.toContain("file-1");
      expect(notApplied).toHaveLength(1);
    });
  });

  it("a link, a file id, and data that isn't base64 stay out and are named", () => {
    const { native, notApplied } = input.messages([user(text, file({ type: "url", url: "https://x.example/" }), file({ type: "file", fileId: "f" }), file({ type: "base64", mediaType: "image/png", data: "https://x.example/" }))]);
    expect(native).toEqual([{ role: "user", content: [text] }]);
    expect(notApplied.map(({ path }) => path)).toEqual([1, 2, 3].map((i) => ["messages", 0, "content", i]));
    expect(notApplied.map(({ reason }) => /by its id/.test(reason))).toEqual([false, true, false]);
  });

  describe("a link", () => {
    const at = (url: string, more: object = {}, type = "image") => user({ type, source: { type: "url", url, ...more } } as never);
    const read = (message: ReturnType<typeof user>, allowLink?: unknown) => {
      const { native, notApplied } = createVercelInput((allowLink === undefined ? {} : { allowLink }) as never).messages([message]);
      return native.length > 0 ? native[0]!.content : notApplied[0]!.reason;
    };
    const url = "https://x.example/a.png";
    it("goes to the model only if the app allows this one", () => {
      const asked: string[] = [];
      const allow = (one: string) => (asked.push(one), one.startsWith("https://x.example/"));
      expect(read(at(url, { mediaType: "image/png" }), allow)).toEqual([{ type: "file", data: url, mediaType: "image/png" }]);
      expect(read(at("https://y.example/a.png"), allow)).toBe("The app doesn't allow this link.");
      expect(asked).toEqual([url, "https://y.example/a.png"]);
      for (const no of [undefined, () => false, () => "yes", () => undefined, async () => true, () => { throw new Error("no"); }]) expect(read(at(url), no)).toBe("The app doesn't allow this link.");
    });
    it("is an http address without a name or password; the app isn't asked about others", () => {
      const allow = vi.fn(() => true);
      for (const bad of ["file:///etc/hosts", "data:image/png;base64,iVBORw0KGgo=", "ftp://x.example/a", "//x.example/a", "a.png", "", "https://me@x.example/a", "https://me:word@x.example/a", "https://x.example/open?to=https://me:word@y.example/a"]) expect(read(at(bad), allow)).toBe("The app doesn't allow this link.");
      expect(allow).not.toHaveBeenCalled();
    });
    it("is asked about in its plain form, and goes on in that form", () => {
      for (const [written, plain] of [["https://x.example", "https://x.example/"], ["HTTPS://X.example/b/../a", "https://x.example/a"], ["https://x.example/a b", "https://x.example/a%20b"], ["http://2130706433/a", "http://127.0.0.1/a"], ["https://x.example\\@y.example/a", "https://x.example/@y.example/a"]] as const) {
        const allow = vi.fn((_: string) => true);
        expect(read(at(written), allow)).toEqual([{ type: "file", data: plain, mediaType: "image/*" }]);
        expect(allow.mock.calls).toEqual([[plain]]);
      }
    });
    it("needs a media type, except for a picture; a document's title is its file name", () => {
      const allow = () => true;
      expect(read(at(url), allow)).toEqual([{ type: "file", data: url, mediaType: "image/*" }]);
      expect(read(at(url, {}, "document"), allow)).toBe("A link to a file needs its media type.");
      expect(read(user({ type: "document", title: "Plan", source: { type: "url", url, mediaType: "application/pdf" } } as never), allow)).toEqual([{ type: "file", data: url, mediaType: "application/pdf", filename: "Plan" }]);
    });
    it("never goes in with the result of a client's tool", async () => {
      const { stored } = await paused([call("c", "pick")]);
      const by = createVercelInput({ clientTools: ["pick"], resultFiles: "file", allowLink: () => true });
      const { native, notApplied } = by.answers({ messages: stored }, [{ results: [{ toolCallId: "c", content: [{ type: "text", text: "a" }, { type: "image", source: { type: "url", url } }] }] }], NOTHING);
      expect(JSON.stringify(native)).not.toContain(url);
      expect(notApplied).toHaveLength(1);
    });
  });

  it("an open question names its tool, with the arguments that the model wrote", async () => {
    const model = { n: 1 };
    const { stored, asks } = await paused([call("c", "pay", model)]);
    expect(input.openAsks({ messages: stored })).toMatchObject([{ toolCall: { name: "pay", input: model } }]);
    (input.openAsks({ messages: stored })[0] as unknown as { toolCall: { input: { n: number } } }).toolCall.input.n = 5; // a copy
    expect(input.openAsks({ messages: stored })).toMatchObject([{ toolCall: { input: model } }]);
    // What an app can give to a client, the list of what is missing, has none of it: from `check()`, and on the error.
    const { missing } = input.check({ messages: stored }, [], NOTHING);
    const thrown = (() => {
      try {
        return input.answers({ messages: stored }, [], NOTHING);
      } catch (error) {
        return error;
      }
    })() as AgInputRefusedError;
    for (const list of [missing, thrown.missing]) {
      expect(list).toMatchObject([{ ask: { askId: asks[0]!.askId } }]);
      expect(list[0]).not.toHaveProperty("toolCall");
    }
    // With arguments that a person has changed, the model's are gone from the stored messages.
    const { native } = input.answers({ messages: stored }, [yes(asks[0]!.askId, { reply: { n: 2 } })], NOTHING);
    const [open] = input.openAsks({ messages: native.messages }) as unknown as [{ mayHaveRun?: boolean; toolCall: object }];
    expect([open.mayHaveRun, open.toolCall]).toEqual([true, { name: "pay" }]);
    const odd = { role: "assistant", content: [{ type: "tool-call", toolCallId: "c", toolName: "pay", input: { at: () => 1 } }] };
    expect(input.openAsks({ messages: [odd] })).toMatchObject([{ toolCall: { name: "pay" } }]);
  });

  it("a document without a file name goes in under its title", () => {
    const source = { type: "base64" as const, mediaType: "application/pdf", data: "JVBERi0xLjQ=" };
    const nameOf = (block: object) => (input.messages([user(block as never)]).native[0]!.content[0] as { filename?: string }).filename;
    expect(nameOf({ type: "document", source, title: "The plan" })).toBe("The plan");
    expect(nameOf({ type: "document", source, title: "" })).toBeUndefined();
    expect(nameOf({ type: "document", source })).toBeUndefined();
    expect(nameOf({ type: "file", source, filename: "a.pdf" })).toBe("a.pdf");
  });

  it("another role is refused, and nothing of the others goes in", () => {
    for (const role of ["assistant", "tool", "system"]) expect(codes(() => input.messages([user(text), { ...user(text), role } as never]))).toEqual(["role"]);
  });
});

describe("settings", () => {
  it("go under the SDK's names; what the setup doesn't offer is named", () => {
    const wished = { model: "big", temperature: 0.5, topP: 0.9, maxTokens: 9, stopSequences: ["."], toolChoice: { type: "tool" as const, name: "pay" }, reasoning: { mode: "enabled" as const, effort: "high" }, system: "x" };
    const open = { model: (name: string) => ({ name }), reasoning: true, temperature: true, topP: true, maxTokens: 9, stopSequences: true, toolChoiceNames: ["pay"] };
    const all = createVercelInput(open).settings(wished);
    expect(all.native).toEqual({ model: { name: "big" }, temperature: 0.5, topP: 0.9, maxOutputTokens: 9, stopSequences: ["."], toolChoice: { type: "tool", toolName: "pay" }, reasoning: "high" });
    expect(all.notApplied.map(({ path }) => path.join("."))).toEqual(["run.system"]);
    expect(createVercelInput(open).support.settings).toEqual(["model", "temperature", "topP", "maxTokens", "stopSequences", "toolChoice", "reasoning"]);
  });

  describe("of a sender are closed unless the app opens them", () => {
    const wished = { temperature: 0, topP: 1, maxTokens: 9, stopSequences: ["."], toolChoice: "none" as const };
    const paths = (setup: object, run: object = wished) => createVercelInput(setup).settings(run).notApplied.map(({ path }) => path[1]);

    it("nothing is applied without a setup, and everything is named", () => {
      const all = { ...wished, model: "big", reasoning: { mode: "enabled" as const, effort: "high" } };
      for (const setup of [undefined, {}]) {
        const { native, notApplied } = createVercelInput(setup).settings(all);
        expect(native).toEqual({});
        expect(notApplied.map(({ path }) => path.join(".")).sort()).toEqual(["run.maxTokens", "run.model", "run.reasoning.effort", "run.reasoning.mode", "run.stopSequences", "run.temperature", "run.toolChoice", "run.topP"]);
        expect(createVercelInput(setup).support.settings).toEqual([]);
      }
    });
    it.each<[keyof typeof wished, unknown, object]>([
      ["temperature", true, { temperature: 0 }],
      ["topP", true, { topP: 1 }],
      ["maxTokens", 9, { maxOutputTokens: 9 }],
      ["stopSequences", true, { stopSequences: ["."] }],
      ["toolChoice", true, { toolChoice: "none" }],
    ])("%s alone, once it is open", (name, value, native) => {
      const input = createVercelInput({ [name]: value });
      expect(input.settings(wished).native).toEqual(native);
      expect(paths({ [name]: value })).toEqual(Object.keys(wished).filter((it) => it !== name));
      expect(input.support.settings).toEqual([name]);
    });
    it("a tool that the sender names needs its name in the list, and the list opens no other choice", () => {
      const native = (setup: object, toolChoice: object | string) => createVercelInput(setup).settings({ toolChoice } as never).native;
      const pay = { type: "tool", name: "pay" };
      expect(native({ toolChoice: true }, pay)).toEqual({});
      expect(paths({ toolChoice: true }, { toolChoice: pay })).toEqual(["toolChoice"]);
      for (const toolChoice of [true, false]) {
        expect(native({ toolChoice, toolChoiceNames: ["pay"] }, pay)).toEqual({ toolChoice: { type: "tool", toolName: "pay" } });
        expect(native({ toolChoice, toolChoiceNames: ["pay"] }, { type: "tool", name: "wipe" })).toEqual({});
      }
      for (const word of ["auto", "none", "required"]) {
        expect(native({ toolChoice: true }, word)).toEqual({ toolChoice: word });
        expect(native({ toolChoiceNames: ["pay", word] }, word)).toEqual({});
      }
      for (const odd of ["pay", { pay: true }, true, null, [7]]) expect(native({ toolChoice: true, toolChoiceNames: odd }, pay)).toEqual({});
      expect(createVercelInput({ toolChoiceNames: ["pay"] }).support.settings).toEqual(["toolChoice"]);
    });
    it("more tokens than the app allows are left out, not cut down", () => {
      for (const maxTokens of [10, 0, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
        expect(createVercelInput({ maxTokens: 9 }).settings({ maxTokens }).native).toEqual({});
        expect(paths({ maxTokens: 9 }, { maxTokens })).toEqual(["maxTokens"]);
      }
    });
    it("what is no switch and no number opens nothing", () => {
      for (const odd of ["true", 1, {}, null, false]) expect(createVercelInput({ temperature: odd, topP: odd, stopSequences: odd, toolChoice: odd } as never).settings({ ...wished, maxTokens: undefined }).native).toEqual({});
      for (const odd of ["9", true, Number.NaN, -9, 9.5, Infinity, null]) expect(createVercelInput({ maxTokens: odd } as never).settings({ maxTokens: 1 }).native).toEqual({});
    });
  });
});

describe("what is no input", () => {
  const all = createVercelInput({ model: (name) => name, reasoning: true });
  const refused = (f: () => unknown): unknown => {
    try {
      return f();
    } catch (error) {
      return error instanceof AgInputRefusedError ? error.refused : error;
    }
  };

  it.each<[string, unknown, unknown[]]>([
    ["a text as stop sequences", { stopSequences: "stop" }, ["run", "stopSequences"]],
    ["a text as a number", { temperature: "1" }, ["run", "temperature"]],
    ["a tool choice that is none", { toolChoice: { type: "tool" } }, ["run", "toolChoice"]],
    ["a text as the reasoning", { reasoning: "high" }, ["run", "reasoning"]],
    ["nothing at all", null, ["run"]],
  ])("settings(): %s is refused with its place", (_, run, path) => {
    const said = refused(() => all.settings(run as never)) as { path: unknown[]; code: string }[];
    expect(said[0]!.code).toBe("malformed");
    expect(said[0]!.path.slice(0, path.length)).toEqual(path);
  });

  it("messages(): anything but a list is refused", () => {
    for (const messages of [null, "hi", { role: "user" }]) expect(refused(() => all.messages(messages as never))).toEqual([{ path: ["messages"], code: "malformed" }]);
  });

  it("the supported kinds name what the converter has", () => {
    expect(all.support.kinds).toEqual(["start", "send", "stop"]);
    expect(all.support.tellsRead).toBe(false);
    expect(createVercelInput({ steering: true }).support).toMatchObject({ kinds: ["start", "send", "interject", "stop"], tellsRead: true });
  });
});

