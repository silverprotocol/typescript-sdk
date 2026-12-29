/**
 * A failed call to a remote agent, as ADK-Python's relay reports it: with the
 * code A2A_CLIENT_ERROR, a message and an `a2a:error` entry. The facet keeps the
 * code and emits one fixed statement in place of the message. The natives are
 * the shapes google-adk 2.17.1 (Python) yields; every free text in them is a
 * planted value. A failure the remote agent reported itself keeps its message.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer, toJsonValue, REQUEST_FAILED, TOOL_FAILED } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const PLANTED = "PLANTED-7f3a";
const STATEMENT = "ADK reported that a call to a remote agent failed. The message is left out.";
const UNCODED = "ADK reported an error message without an error code. The message is left out.";

function drive(natives: JsonValue[], host: boolean): AgEvent[] {
  const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk", hostCompletion: host });
  const out = [...natives.flatMap((e) => n.push(e)), ...(host ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
  const r = new Reducer();
  for (const e of out) {
    expect(() => AgEvent.parse(e), JSON.stringify(e)).not.toThrow();
    r.push(e);
  }
  expect(r.needsResync).toBe(false);
  expect(JSON.stringify(r.result())).not.toContain("PLANTED");
  return out;
}
const closes = (out: AgEvent[]): unknown[] => out.flatMap((e) => (/^turn\.(done|error|abort)$/.test(e.type) ? [[e.type, Reflect.get(e, "code"), Reflect.get(e, "message")]] : []));
const card = `Failed to initialize remote A2A agent: Failed to resolve AgentCard from URL http://user:${PLANTED}@127.0.0.1:1/card.json?key=${PLANTED}: All connection attempts failed`;
const request = `A2A request failed: Network error for url 'http://127.0.0.1/rpc?key=${PLANTED}'`;
const python = (message: JsonValue, metadata: Obj = {}, extra: Obj = {}): Obj => ({ id: "e-1", timestamp: 1, invocationId: "inv-1", author: "remote", actions: { stateDelta: {} }, errorCode: "A2A_CLIENT_ERROR", errorMessage: message, customMetadata: { "a2a:error": message, ...metadata }, ...extra });
const { customMetadata: _none, ...codeOnly } = python(card);
const mapped: Array<[string, Obj]> = [
  ["a failed card load", python(card)],
  ["a failed request", python(request, { "a2a:status_code": "500", "a2a:request": { text: PLANTED } })],
  ["the metadata in Python's spelling", { ...codeOnly, custom_metadata: { "a2a:error": card } }],
  ["the code alone", codeOnly],
  ["the entry beside another code", python(card, {}, { errorCode: "UNAVAILABLE" })],
  ["the entry beside another code, in Python's spelling", { ...codeOnly, errorCode: "UNAVAILABLE", custom_metadata: { "a2a:error": card } }],
];
const snake: Obj = { id: "e-1", invocation_id: "inv-1", author: "remote", error_code: "A2A_CLIENT_ERROR", error_message: card, custom_metadata: { "a2a:error": card, "a2a:status_code": "500" } };

describe("createAdkNormalizer — a failed call to a remote agent, reported with an error code", () => {
  it("keeps the code, emits the fixed statement in place of the message, and closes the turn as an error", () => {
    for (const [label, native] of mapped) {
      for (const host of [false, true]) {
        const out = drive([native], host);
        expect(JSON.stringify(out), label).not.toContain("PLANTED");
        expect(closes(out), label).toEqual([["turn.error", native["errorCode"], STATEMENT]]);
      }
    }
  });

  it("does so in a native it passes through unparsed, in either spelling, and keeps the code and the status entry", () => {
    const { invocationId: _id, ...unparsed } = python(card, { "a2a:status_code": "500" });
    for (const [native, code, message, metadata] of [[snake, "error_code", "error_message", "custom_metadata"], [unparsed, "errorCode", "errorMessage", "customMetadata"]] as const) {
      const out = drive([native], true);
      expect(JSON.stringify(out)).not.toContain("PLANTED");
      const carried: unknown = out.flatMap((e) => (e.type === "ext.google.unparsed" ? [Reflect.get(Object(e), "native")] : []))[0];
      expect(carried).toMatchObject({ [code]: "A2A_CLIENT_ERROR", [message]: STATEMENT, [metadata]: { "a2a:status_code": "500" } });
    }
  });

  it("the code alone and the entry alone are each enough in an unparsed native", () => {
    const { error_code: _code, ...entryOnly } = snake;
    const { custom_metadata: _metadata, ...codeAlone } = snake;
    for (const native of [{ ...entryOnly, error_code: "UNAVAILABLE" }, codeAlone] as Obj[]) {
      const text = JSON.stringify(drive([native], true));
      expect(text).not.toContain("PLANTED");
      expect(text).toContain(STATEMENT);
    }
  });

  it("does not vary with the message: any two give byte-identical output, whatever its type", () => {
    const one = JSON.stringify(drive([python("a")], true));
    for (const message of ["", STATEMENT, PLANTED, PLANTED.repeat(50)]) expect(JSON.stringify(drive([python(message)], true))).toBe(one);
    for (const message of [{ nested: PLANTED }, [PLANTED]] as JsonValue[]) for (const host of [false, true]) expect(JSON.stringify(drive([python(message)], host))).not.toContain("PLANTED");
  });

  it("gives a failure the remote agent reported itself, and a model's error, the general text and not the relay's statement (negative controls)", () => {
    for (const [code, message, metadata] of [
      ["A2A_TASK_FAILED", "The invoice number is not valid.", { "a2a:task_id": "task-1", "a2a:response": { status: { state: "TASK_STATE_FAILED" } }, "a2a:request": {} }],
      ["RESOURCE_EXHAUSTED", "Quota exceeded.", undefined],
    ] as const) {
      const native: Obj = { invocationId: "inv-1", author: "remote", errorCode: code, errorMessage: message, ...(metadata !== undefined ? { customMetadata: metadata } : {}) };
      for (const host of [false, true]) expect(closes(drive([toJsonValue(native)], host)), code).toEqual([["turn.error", code, REQUEST_FAILED]]);
    }
  });

  it("a message without a code keeps its own statement, also beside an a2a:error entry", () => {
    const { errorCode: _code, ...uncoded } = python(card);
    const text = JSON.stringify(drive([uncoded], true));
    expect(text).toContain(UNCODED);
    expect(text).not.toContain(STATEMENT);
    expect(text).not.toContain("PLANTED");
  });
});

/** The events of a task-mode relay whose call failed, as google-adk 2.17.1 (with a code) and 2.16.1 (without) yield them. */
const taskMode = (failure: Obj, message: string): Obj[] => [
  { invocationId: "inv-1", author: "root", content: { role: "model", parts: [{ functionCall: { id: "call-1", name: "r", args: { request: "hi" } } }] } },
  { invocationId: "inv-1", author: "r", errorMessage: message, ...failure },
  { invocationId: "inv-1", author: "r", errorMessage: message, content: { role: "user", parts: [{ functionResponse: { name: "finish_task", response: { result: "Task failed." } } }] } },
  { invocationId: "inv-1", author: "r", output: { error: message } },
  { invocationId: "inv-1", author: "join", output: { r: { error: message } } },
  { invocationId: "inv-1", author: "user", content: { role: "user", parts: [{ functionResponse: { id: "call-1", name: "r", response: { error: message } } }] } },
];
const events = (natives: JsonValue[]): AgEvent[] => {
  const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk" });
  return [...natives.flatMap((e) => n.push(e)), ...n.flush()];
};
const toolErrors = (out: AgEvent[]): unknown[] => out.flatMap((e) => (e.type === "tool.done" ? [Reflect.get(e, "errorText")] : []));

describe("createAdkNormalizer — the copies of a failed relay call's message in task mode", () => {
  it("leaves the message out of the node's output and of the function response, and gives the tool result the statement of the event", () => {
    for (const [failure, statement] of [[{ errorCode: "A2A_CLIENT_ERROR", customMetadata: { "a2a:error": card } }, STATEMENT], [{}, UNCODED]] as Array<[Obj, string]>) {
      const out = events(taskMode(failure, card));
      expect(JSON.stringify(out)).not.toContain("PLANTED");
      expect(toolErrors(out)).toContain(statement);
      const r = new Reducer();
      for (const e of out) r.push(e);
      expect(JSON.stringify(r.result())).not.toContain("PLANTED");
    }
  });

  it("does so for events in Python's spelling", () => {
    const out = events([snake, { author: "r", output: { error: card } }, { invocation_id: "inv-1", author: "user", content: { role: "user", parts: [{ function_response: { id: "call-1", name: "r", response: { error: card } } }] } }]);
    expect(JSON.stringify(out)).not.toContain("PLANTED");
  });

  it("the copies of a failure the remote agent reported, which has a task id, are left out as well", () => {
    const text = "Remote A2A task failed: The invoice number is not valid.";
    const out = events(taskMode({ customMetadata: { "a2a:error": text, "a2a:task_id": "task-1" } }, text));
    expect(JSON.stringify(out)).not.toContain(text);
    expect(toolErrors(out)).toContain(UNCODED);
  });

  it("every other tool error has the text of a failed tool: another text, a text no event reported first, and one from another invoke; the text in another member stays (negative controls)", () => {
    const result = (response: Obj): Obj => ({ invocationId: "inv-1", author: "user", content: { role: "user", parts: [{ functionResponse: { id: "call-1", name: "r", response } }] } });
    const failure: Obj = { invocationId: "inv-1", author: "r", errorCode: "A2A_CLIENT_ERROR", errorMessage: "same text" };
    const call: Obj = taskMode({}, "")[0]!;
    expect(toolErrors(events([call, failure, result({ error: "File not found." })]))).toContain(TOOL_FAILED);
    expect(JSON.stringify(events([call, failure, result({ note: "same text" })]))).toContain("same text");
    expect(toolErrors(events([call, result({ error: "same text" }), failure]))).toContain(TOOL_FAILED);
    events([failure]);
    expect(toolErrors(events([call, result({ error: "same text" })]))).toContain(TOOL_FAILED);
  });

  it("remembers a message on an event with content and a coded one too, and not an empty one", () => {
    const text = "Remote text";
    const call: Obj = taskMode({}, "")[0]!;
    const copy = taskMode({}, text).slice(-1);
    const kept: Obj[] = [
      { invocationId: "inv-1", author: "r", errorMessage: text, content: { role: "model", parts: [{ text: "Hi" }] } },
      { invocationId: "inv-1", author: "r", errorCode: "A2A_TASK_FAILED", errorMessage: text },
    ];
    for (const event of kept) expect(JSON.stringify(events([call, event, ...copy]))).not.toContain(text);
    const empty = JSON.stringify(events([call, { invocationId: "inv-1", author: "r", errorMessage: "" }, { invocationId: "inv-1", author: "r", output: { error: "" } }]));
    expect(empty).toContain('"output":{"error":""}');
  });
});

describe("createAdkNormalizer — an error code or a finish reason that is not a string", () => {
  it("every event stays valid, and a value that is an object or an array is not emitted", () => {
    const values: JsonValue[] = [7, 0, true, false, null, { nested: PLANTED }, [PLANTED]];
    for (const value of values) {
      for (const member of [{ errorCode: value }, { errorCode: value, errorMessage: PLANTED }, { finishReason: value }] as Obj[]) {
        for (const host of [false, true]) expect(JSON.stringify(drive([{ invocationId: "inv-1", author: "a", turnComplete: true, ...member }], host)), JSON.stringify(member)).not.toContain("PLANTED");
      }
    }
  });

  it("a number or a boolean is in finishReasonRaw as text", () => {
    for (const [value, text] of [[7, "7"], [true, "true"]] as const) {
      for (const member of [{ errorCode: value }, { finishReason: value }] as Obj[]) {
        const done = drive([{ invocationId: "inv-1", author: "a", turnComplete: true, ...member }], true).find((e) => e.type === "turn.done");
        expect(done === undefined ? undefined : Reflect.get(done, "finishReasonRaw"), JSON.stringify(member)).toBe(text);
      }
    }
  });
});
