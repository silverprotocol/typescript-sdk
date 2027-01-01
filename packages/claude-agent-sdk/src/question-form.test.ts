// A paused question of Claude Code is a form with its choices, and the filled form answers it.
import { approvalAskId, AgEvent, AgPausedAsk, AgInputRefusedError, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudeGiven, type ClaudePause, createClaudeInput, createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const usage = { input_tokens: 1, output_tokens: 1 };
const question = (text: string, more: Json = {}): Json => ({ question: text, header: "Size", multiSelect: false, options: [{ label: "Small", description: "fits" }, { label: "Large", description: "is wide", preview: "x" }], ...more });
const OWN_WORDS = { type: "string", minLength: 1 };
const ONE = { title: "Size", anyOf: [{ const: "Small", description: "fits" }, { const: "Large", description: "is wide" }, OWN_WORDS] };
const call = (input: JsonValue, name = "AskUserQuestion"): Json => ({ id: "t1", name, input });
function askOf(input: JsonValue, name?: string): AgPausedAsk | undefined {
  const n = createClaudeNormalizer({ invokeId: "i" });
  const base = { uuid: "u", session_id: "s1", parent_tool_use_id: null };
  const evs = [
    { type: "assistant", ...base, message: { id: "m", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", ...call(input, name) }], stop_reason: "tool_use", usage } },
    { type: "result", ...base, subtype: "success", is_error: false, num_turns: 1, result: "", stop_reason: "tool_deferred", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], deferred_tool_use: call(input, name) },
  ].flatMap((f) => n.push(f)).concat(n.flush());
  for (const e of evs) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
  const [asked] = evs.flatMap((e) => (e.type === "hitl.ask" ? [e] : []));
  const close = AgEvent.parse(evs.at(-1));
  if (close.type !== "turn.done" || typeof close.outcome !== "object" || close.outcome === null || !("asks" in close.outcome)) throw new Error("not paused");
  const [ask] = AgPausedAsk.array().parse(close.outcome.asks);
  expect(asked).toMatchObject({ ...ask });
  return ask;
}
const pause = (input: Json): ClaudePause => ({ type: "parked", sessionId: "s1", call: { id: "t1", name: "AskUserQuestion", input }, inputIds: ["in1"] });
const converter = createClaudeInput();
const idOf = (input: Json): string => approvalAskId("t1", { pause: "s1", toolName: "AskUserQuestion", arguments: input });
const given = (input: Json, reply: JsonValue): ClaudeGiven[] => [{ forInputId: "in1", answers: [{ askId: idOf(input), status: "resolved", reply }] }];
const NOBODY = { started: [] };
const answersOf = (input: Json, reply: JsonValue): unknown => {
  const { native } = converter.answers(pause(input), given(input, reply), NOBODY);
  if (native.type !== "parked" || native.hook.permissionDecision !== "allow") throw new Error("not a yes");
  return native.hook.updatedInput;
};

describe("a paused question of Claude Code", () => {
  it("is a form with one property for each question, in order, and its choices", () => {
    expect(askOf({ questions: [question("Which size?"), question("Which colours?", { header: "Colours", multiSelect: true }), question("Why?", { header: 7, options: [] })] })).toEqual({
      askId: expect.any(String),
      kind: "form",
      toolCallId: "t1",
      schema: {
        type: "object",
        properties: { "Which size?": ONE, "Which colours?": { title: "Colours", type: "array", minItems: 1, items: { anyOf: ONE.anyOf } }, "Why?": { anyOf: [OWN_WORDS] } },
        required: ["Which size?", "Which colours?", "Why?"],
      },
    });
  });
  it("is an approval where no question can be read, or two have the same text, and so is every other call", () => {
    const plain = { askId: expect.any(String), kind: "approval", toolCallId: "t1" };
    const others: JsonValue[] = [{}, { questions: "x" }, { questions: [] }, { questions: [{ header: "x" }, 7] }, { questions: [question("A"), question("A")] }, { questions: [question("__proto__")] }];
    for (const input of others) expect(askOf(input), JSON.stringify(input)).toEqual(plain);
    expect(askOf({ questions: [question("A")] }, "mcp__s__ask")).toEqual(plain);
  });
  it("is the same question where the app asks for it by its pause", () => {
    const input = { questions: [question("Which size?")] };
    expect(converter.openAsks(pause(input)).map(({ ask }) => ask)).toEqual([askOf(input)]);
  });
  it("is answered by the filled form, or by the tool's own form of it", () => {
    const input = { questions: [question("Which size?"), question("Which colours?", { multiSelect: true })] };
    const answers = { "Which size?": "Small", "Which colours?": "Small, Large" };
    expect(answersOf(input, { "Which size?": "Small", "Which colours?": ["Small", "Large"] })).toEqual({ ...input, answers });
    expect(answersOf(input, { answers })).toEqual({ ...input, answers });
    // A question can be named like the tool's own member.
    expect(answersOf({ questions: [question("answers")] }, { answers: "Small" })).toMatchObject({ answers: { answers: "Small" } });
  });
  it("shows no login in a question's address, and still knows the question by the name that a client saw", () => {
    const asked = "Take https://me:secret@example.com/x ?";
    const input = { questions: [question(asked), question("B")] };
    const names = Object.keys(Object(Object(askOf(input)?.schema)["properties"]));
    expect(JSON.stringify(askOf(input))).not.toContain("secret");
    expect(names).toHaveLength(2);
    expect(answersOf(input, { [names[0] ?? ""]: "Small", B: "Large" })).toMatchObject({ answers: { [asked]: "Small", B: "Large" } });
    expect(() => answersOf(input, { [names[0] ?? ""]: "Small", [asked]: "Large", B: "x" })).toThrow(AgInputRefusedError);
  });
  it("refuses a reply that leaves a question open, adds one, or holds no text", () => {
    const input = { questions: [question("A"), question("B")] };
    const wrong: JsonValue[] = [{ A: "x" }, { A: "x", B: "y", C: "z" }, { A: "x", B: 7 }, { A: "x", B: [] }, { A: "x", B: [1] }, { A: "x", B: null }, "x", null, [], {}, { answers: { A: "x" } }, { answers: { A: "x", B: "y" }, more: 1 }, { A: "x", B: ["y", "z"] }, { A: "x", B: "" }, { A: "x", B: [""] }];
    expect(answersOf(input, { A: "x", B: "something else" })).toMatchObject({ answers: { B: "something else" } });
    expect(answersOf(input, { A: "x", B: ["y"] })).toMatchObject({ answers: { A: "x", B: "y" } });
    for (const reply of wrong) expect(() => answersOf(input, reply), JSON.stringify(reply)).toThrow(AgInputRefusedError);
  });
});
