/**
 * What a client reads about a failure. The words of ADK, the runtime or a provider
 * stay on the server; a fixed text and the code go out. `carryErrorText` sends the
 * words without known forms of keys. What an app or a tool says itself goes out.
 */
import { AgEvent, type JsonValue, reduce, REQUEST_FAILED, TOOL_FAILED, UnsupportedOptionError } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { ADK_HOST_ERROR_TYPE, createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
/** A word that no rule knows, and a key in a known form: made up. */
const WORD = "PLANTEDWORD";
const KEY = "AIzaSyD-MADEUP0123456789012345678901234";
const TEXT = `Upstream said ${WORD} for key ${KEY}`;

const ev = (extra: Obj): Obj => ({ invocationId: "inv", author: "agent", ...extra });
const call = ev({ content: { role: "model", parts: [{ functionCall: { id: "c1", name: "look", args: {} } }] } });
const answer = (response: Obj, id: Obj = { id: "c1" }): Obj => ev({ content: { role: "user", parts: [{ functionResponse: { ...id, name: "look", response } }] } });
const run = (natives: unknown[], carryErrorText?: boolean): AgEvent[] => {
  const n = createAdkNormalizer({ invokeId: "i", ...(carryErrorText !== undefined ? { carryErrorText } : {}) });
  const out = [...natives.flatMap((e) => n.push(structuredClone(e) as JsonValue)), ...n.flush()];
  for (const e of out) expect(AgEvent.safeParse(e).success, e.type).toBe(true);
  return out;
};
/** The stream and what a client stores of it. */
const all = (out: AgEvent[]): string => JSON.stringify([out, reduce(out).result]);
const done = (out: AgEvent[]): Obj => out.find((e) => e.type === "tool.done") as unknown as Obj;

/** A text Node writes, which the helper replaces as a whole. */
const NODE = `Headers.append: "${KEY}" is an invalid header value.`;

const RETRY = "ERROR_HANDLED_BY_REFLECT_AND_RETRY_PLUGIN";
/** Every place where ADK writes a failure's words, with the text that stands in for them. */
const PLACES: Array<[string, unknown[], string]> = [
  ["an error in an event", [ev({ errorCode: "UNKNOWN_ERROR", errorMessage: TEXT })], REQUEST_FAILED],
  ["an error of a workflow's node, thrown again", [ev({ errorCode: "UNKNOWN_ERROR", errorMessage: TEXT, isNodeError: true, errorType: "Error", attemptCount: 1 }), { type: ADK_HOST_ERROR_TYPE, code: "run_failed", message: TEXT }], REQUEST_FAILED],
  ["a caught Error handed over", [call, Object.assign(new Error(TEXT), { type: ADK_HOST_ERROR_TYPE, code: "run_failed" })], REQUEST_FAILED],
  ["a caught Error that is no sentinel", [new Error(TEXT)], REQUEST_FAILED],
  ["an event that is not an ADK event", [{ author: "x", errorCode: "E", errorMessage: TEXT }], REQUEST_FAILED],
  ["an event inside one that is not an ADK event", [{ author: "x", events: [{ error_code: "E", error_message: TEXT }] }], REQUEST_FAILED],
  ["a tool that threw", [call, answer({ error: TEXT })], TOOL_FAILED],
  ["a tool that threw an object", [call, answer({ error: { message: TEXT, code: "E", headers: { a: TEXT } } })], TOOL_FAILED],
  ["a tool that threw a list", [call, answer({ error: [TEXT] })], TOOL_FAILED],
  ["a failed result that matches no call", [answer({ error: TEXT }, {})], TOOL_FAILED],
  ["the retry plugin for tools", [call, answer({ response_type: RETRY, error_type: "Error", error_details: TEXT, retry_count: 1, reflection_guidance: `Try again: ${TEXT}` })], TOOL_FAILED],
  ["the retry plugin for the model", [ev({ content: { role: "model", parts: [{ functionCall: { id: "m1", name: "adk_handle_model_error", args: { response_type: RETRY, error_type: "500", error_details: TEXT } } }] } })], REQUEST_FAILED],
  ["ADK's Google tools", [call, answer({ status: "ERROR", error_details: TEXT })], TOOL_FAILED],
  ["ADK's search tool", [call, answer({ status: "error", error_message: TEXT })], TOOL_FAILED],
];

describe("the words of ADK, the runtime or a provider", () => {
  it.each(PLACES)("%s: stay on the server, and a fixed text goes out", (_label, natives, fixed) => {
    const wire = all(run(natives));
    expect(wire).not.toContain(WORD);
    expect(wire).not.toContain(KEY);
    expect(wire).toContain(fixed);
  });

  it.each(PLACES)("%s: go out without the key when the app asks for them", (_label, natives) => {
    const wire = all(run(natives, true));
    expect(wire).toContain(WORD);
    expect(wire).not.toContain(KEY);
  });

  it("a copy of such a text goes too: in shared state, an agent's state, a node's output and the metadata, before and after", () => {
    const failed = ev({ errorCode: "E", errorMessage: TEXT });
    const copies: Obj[] = [
      { actions: { stateDelta: { last: { error: TEXT }, list: [TEXT] } } },
      { actions: { agentState: { why: TEXT } } },
      { output: { reason: TEXT } },
      { output: TEXT },
      { output: { error: TEXT }, content: { role: "model", parts: [{ text: JSON.stringify({ error: TEXT }) }] } },
      { customMetadata: { note: TEXT } },
    ];
    for (const copy of copies) {
      expect(all(run([failed, ev(copy)])), JSON.stringify(copy)).not.toContain(WORD);
      expect(all(run([call, ev({ ...copy, content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "look", response: { error: TEXT } } }] } })])), JSON.stringify(copy)).not.toContain(WORD);
      expect(all(run([ev(copy)])), "no failure had it").toContain(WORD);
      expect(all(run([failed, ev(copy)], true)), JSON.stringify(copy)).not.toContain(KEY);
    }
  });

  it("a word that a failure and the app both use stays where it isn't an error", () => {
    const out = run([ev({ errorCode: "E", errorMessage: "failed" }), ev({ actions: { stateDelta: { status: "failed", error: "failed" } } })]);
    expect(out.find((e) => e.type === "state.delta")).toMatchObject({ patch: { status: "failed", error: REQUEST_FAILED } });
  });
});

describe("what goes out as it is", () => {
  it("the app's own text for an error, without a key in it", () => {
    for (const carry of [false, true]) {
      const wire = all(run([call, { type: ADK_HOST_ERROR_TYPE, code: "run_failed", message: `Please try again, ${TEXT}` }], carry));
      expect(wire).toContain(`Please try again, Upstream said ${WORD}`);
      expect(wire).not.toContain(KEY);
    }
  });

  it("an MCP server's own error result, without a key in it, and with its links and files", () => {
    const uri = "https://files.example/a?signature=abc";
    for (const carry of [false, true]) {
      const wire = all(run([call, answer({ isError: true, content: [{ type: "text", text: TEXT }, { type: "resource", resource: { uri, text: TEXT } }], structuredContent: { why: TEXT }, _meta: { why: TEXT } })], carry));
      expect(wire).toContain(WORD);
      expect(wire).toContain(uri);
      expect(wire).not.toContain(KEY);
    }
  });

  it("ADK's fixed sentences, and the outcome of a call", () => {
    for (const [error, outcome] of [
      ["This tool call is rejected.", "denied"],
      ["Tool call rejected from confirmation flow.", "denied"],
      ["This tool call requires confirmation, please approve or reject.", "ok"],
      ["Invocation was aborted by client.", "error"],
    ] as const) {
      const result = done(run([call, answer({ error })]));
      expect(result["outcome"]).toBe(outcome);
      expect(JSON.stringify(result["content"])).toContain(error);
    }
    expect(run([ev({ errorCode: "UNKNOWN_ERROR", errorMessage: "Max number of llm calls limit of 8 exceeded" })]).find((e) => e.type === "error")).toMatchObject({ message: "Max number of llm calls limit of 8 exceeded" });
    expect(run([ev({ errorCode: "UNKNOWN_ERROR", errorMessage: `Max number of llm calls limit of 8 exceeded ${WORD}` })]).find((e) => e.type === "error")).toMatchObject({ message: REQUEST_FAILED });
  });

  it("a policy's reason for refusing a call, without a key in it, and the call stays refused", () => {
    const result = done(run([call, answer({ error: `This tool call is rejected by policy engine. Reason: ${TEXT}` })]));
    expect(done(run([call, answer({ error: `This tool call is rejected by policy engine. Reason: ${NODE}` })]))["outcome"]).toBe("denied");
    expect(result["outcome"]).toBe("denied");
    expect(JSON.stringify(result)).toContain(WORD);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("every ordinary result, whatever its members are named", () => {
    for (const response of [
      { result: TEXT },
      { status: "failed", message: TEXT },
      { status: "error", error_message: TEXT, page: 1 },
      { error_details: TEXT },
      { error: null, error_code: TEXT },
      { response_type: "OTHER", error_details: TEXT, reflection_guidance: TEXT },
    ] as Obj[]) {
      const result = done(run([call, answer(response)]));
      expect(result["outcome"]).toBe("ok");
      expect(result["content"], JSON.stringify(response)).toEqual([{ type: "data", name: "look", data: response }]);
    }
  });

  it("the plugin's result stays a success, with its other members", () => {
    const result = done(run([call, answer({ response_type: RETRY, error_type: "TypeError", error_details: TEXT, retry_count: 2, reflection_guidance: TEXT })]));
    expect(result).toMatchObject({ outcome: "ok", content: [{ type: "data", data: { response_type: RETRY, error_type: "TypeError", error_details: TOOL_FAILED, retry_count: 2, reflection_guidance: TOOL_FAILED } }] });
  });
});

describe("the code of a failure", () => {
  it("goes out beside the fixed text when it is a code, and not when it is a free text", () => {
    const errorOf = (errorCode: string) => run([ev({ errorCode, errorMessage: "m" })]).find((e) => e.type === "error");
    expect(errorOf("RESOURCE_EXHAUSTED")).toMatchObject({ code: "RESOURCE_EXHAUSTED", message: REQUEST_FAILED });
    for (const code of [`Denied for ${WORD}`, KEY]) expect(errorOf(code), code).not.toHaveProperty("code");
    const closed = all(run([ev({ errorCode: `Denied for ${WORD}`, turnComplete: true })]));
    expect(closed).not.toContain(WORD);
    expect(done(run([call, answer({ error: "m", error_code: "E_1" })]))).toMatchObject({ errorCode: "E_1", errorText: TOOL_FAILED });
    expect(done(run([call, answer({ error: "m", error_code: `Denied for ${WORD}` })]))).not.toHaveProperty("errorCode");
  });

  it("two failures with one code are still two, and a repeat of one is still one", () => {
    const count = (natives: Obj[]) => run(natives).filter((e) => e.type === "error").length;
    const failed = (errorMessage: string, partial: boolean) => ev({ errorCode: "429", errorMessage, partial, usageMetadata: { promptTokenCount: 5, totalTokenCount: 5 } });
    expect(count([failed("first words", true), failed("first words", false)])).toBe(1);
    expect(count([failed("first words", true), failed("other words", false)])).toBe(2);
  });
});

describe("the option carryErrorText", () => {
  it("accepts true and false, and refuses anything else when the normalizer is created", () => {
    for (const value of [true, false, undefined]) expect(() => createAdkNormalizer({ carryErrorText: value as boolean })).not.toThrow();
    for (const value of ["false", "true", 0, 1, null, {}]) expect(() => createAdkNormalizer({ carryErrorText: value as unknown as boolean }), String(value)).toThrow(UnsupportedOptionError);
  });
});
