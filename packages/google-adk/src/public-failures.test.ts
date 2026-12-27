/**
 * What a client reads about a failure: the words of ADK, the runtime, a provider,
 * the app or a tool, without known forms of keys, tokens and passwords.
 */
import { AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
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
const run = (natives: unknown[]): AgEvent[] => {
  const n = createAdkNormalizer({ invokeId: "i" });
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
/** Every place where ADK writes a failure's words. */
const PLACES: Array<[string, unknown[]]> = [
  ["an error in an event", [ev({ errorCode: "UNKNOWN_ERROR", errorMessage: TEXT })]],
  ["an error of a workflow's node, thrown again", [ev({ errorCode: "UNKNOWN_ERROR", errorMessage: TEXT, isNodeError: true, errorType: "Error", attemptCount: 1 }), { type: ADK_HOST_ERROR_TYPE, code: "run_failed", message: TEXT }]],
  ["a caught Error handed over", [call, Object.assign(new Error(TEXT), { type: ADK_HOST_ERROR_TYPE, code: "run_failed" })]],
  ["a caught Error that is no sentinel", [new Error(TEXT)]],
  ["an event that is not an ADK event", [{ author: "x", errorCode: "E", errorMessage: TEXT }]],
  ["an event inside one that is not an ADK event", [{ author: "x", events: [{ error_code: "E", error_message: TEXT }] }]],
  ["a tool that threw", [call, answer({ error: TEXT })]],
  ["a tool that threw an object", [call, answer({ error: { message: TEXT, code: "E", headers: { a: TEXT } } })]],
  ["a tool that threw a list", [call, answer({ error: [TEXT] })]],
  ["a failed result that matches no call", [answer({ error: TEXT }, {})]],
  ["the retry plugin for tools", [call, answer({ response_type: RETRY, error_type: "Error", error_details: TEXT, retry_count: 1, reflection_guidance: `Try again: ${TEXT}` })]],
  ["the retry plugin for the model", [ev({ content: { role: "model", parts: [{ functionCall: { id: "m1", name: "adk_handle_model_error", args: { response_type: RETRY, error_type: "500", error_details: TEXT } } }] } })]],
  ["ADK's Google tools", [call, answer({ status: "ERROR", error_details: TEXT })]],
  ["ADK's search tool", [call, answer({ status: "error", error_message: TEXT })]],
];

describe("the words of a failure", () => {
  it.each(PLACES)("%s: go out without the key", (_label, natives) => {
    const wire = all(run(natives));
    expect(wire).toContain(WORD);
    expect(wire).not.toContain(KEY);
  });

  it("a copy of such a text has no key either: in shared state, an agent's state, a node's output and the metadata", () => {
    const failed = ev({ errorCode: "E", errorMessage: TEXT });
    const copies: Obj[] = [{ actions: { stateDelta: { last: { error: TEXT }, list: [TEXT] } } }, { actions: { agentState: { why: TEXT } } }, { output: { reason: TEXT } }, { output: TEXT }, { output: { error: TEXT }, content: { role: "model", parts: [{ text: JSON.stringify({ error: TEXT }) }] } }, { customMetadata: { note: TEXT } }];
    for (const copy of copies) {
      const wire = all(run([failed, ev(copy)]));
      expect(wire, JSON.stringify(copy)).toContain(WORD);
      expect(wire, JSON.stringify(copy)).not.toContain(KEY);
      expect(all(run([ev(copy)])), "no failure had it").toContain(KEY);
    }
  });

  it("the app's own text for an error, and an MCP server's own error result with its links", () => {
    const uri = "https://files.example/a?signature=abc";
    for (const natives of [
      [call, { type: ADK_HOST_ERROR_TYPE, code: "run_failed", message: `Please try again, ${TEXT}` }],
      [call, answer({ isError: true, content: [{ type: "text", text: TEXT }, { type: "resource", resource: { uri, text: TEXT } }], structuredContent: { why: TEXT }, _meta: { why: TEXT } })],
    ]) {
      const wire = all(run(natives));
      expect(wire).toContain(WORD);
      expect(wire).not.toContain(KEY);
    }
    expect(all(run([call, answer({ isError: true, content: [{ type: "resource", resource: { uri, text: "x" } }] })]))).toContain(uri);
  });

  it("an ordinary reason comes through as it is, and so does the outcome", () => {
    for (const [error, outcome] of [["The file was not found.", "error"], ["This tool call is rejected.", "denied"], ["This tool call is rejected by policy engine. Reason: too large", "denied"], ["This tool call requires confirmation, please approve or reject.", "ok"]] as const) {
      const result = done(run([call, answer({ error })]));
      expect(result["outcome"]).toBe(outcome);
      expect(result["content"]).toEqual([{ type: "data", name: "look", data: { error } }]);
    }
    expect(done(run([call, answer({ error: `This tool call is rejected by policy engine. Reason: ${TEXT}` })]))["outcome"]).toBe("denied");
    const refused = done(run([call, answer({ error: `This tool call is rejected by policy engine. Reason: ${NODE}` })]));
    expect(refused["outcome"]).toBe("denied");
    expect(JSON.stringify(refused)).not.toContain(KEY);
  });

  it("every ordinary result comes through as it is, whatever its members are named", () => {
    for (const response of [{ result: TEXT }, { status: "failed", message: TEXT }, { status: "error", error_message: TEXT, page: 1 }, { error_details: TEXT }, { error: null, error_code: TEXT }] as Obj[])
      expect(done(run([call, answer(response)]))["content"], JSON.stringify(response)).toEqual([{ type: "data", name: "look", data: response }]);
  });

  it("a caught Error keeps its usage", () => {
    const caught = Object.assign(new Error("m"), { type: ADK_HOST_ERROR_TYPE, code: "E", usage: { inputTokens: 3 } });
    const n = createAdkNormalizer({ invokeId: "i" });
    expect([...n.push(caught as unknown as JsonValue)].find((e) => e.type === "turn.error")).toMatchObject({ message: "m", code: "E", usage: { inputTokens: 3 } });
  });
});
