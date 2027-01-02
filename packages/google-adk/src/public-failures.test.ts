/**
 * What a client reads about a failure. The words of ADK, the runtime or a provider
 * stay on the server; a fixed text and the code go out. `carryErrorText` sends the
 * words without known forms of keys. What an app or a tool says itself goes out.
 */
import { AgEvent, type JsonValue, reduce, REQUEST_FAILED, TOOL_FAILED, UnsupportedOptionError } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { withPublicResponses } from "./failure-text.js";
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
  const n = createAdkNormalizer({ invokeId: "i", carrySummary: true, carryOriginal: true, ...(carryErrorText !== undefined ? { carryErrorText } : {}) });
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
      { customMetadata: { note: TEXT } }, { nodeInfo: { path: "p", note: TEXT } }, { actions: { setModelResponse: { why: TEXT } } }, { actions: { compaction: { startTimestamp: 1, endTimestamp: 2, compactedContent: { role: "model", parts: [{ text: TEXT }] } } } },
    ];
    for (const copy of copies) {
      expect(all(run([failed, ev(copy)])), JSON.stringify(copy)).not.toContain(WORD);
      expect(all(run([call, ev({ ...copy, content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "look", response: { error: TEXT } } }] } })])), JSON.stringify(copy)).not.toContain(WORD);
      expect(all(run([ev(copy)])), "no failure had it").toContain(WORD);
      expect(all(run([failed, ev(copy)], true)), JSON.stringify(copy)).not.toContain(KEY);
    }
  });

  it("a word that a failure and the app both use stays where it isn't an error", () => {
    const stateAfter = (text: string) => run([ev({ errorCode: "E", errorMessage: text }), ev({ actions: { stateDelta: { status: text, error: text } } })]).find((e) => e.type === "state.delta");
    expect(stateAfter("It failed.")).toMatchObject({ patch: { status: "It failed.", error: REQUEST_FAILED } });
    expect(stateAfter("failed")).toMatchObject({ patch: { status: "failed", error: "failed" } });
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
      expect(wire).toContain("https://files.example/a?signature=[removed]");
      expect(wire).not.toContain(KEY);
    }
  });

  it("ADK's fixed sentences, and the outcome of a call", () => {
    for (const [error, outcome] of [
      ["This tool call is rejected.", "denied"],
      ["Tool call rejected from confirmation flow.", "denied"],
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
      // A text the tool returned, as ADK wraps it, is a text block.
      expect(result["content"], JSON.stringify(response)).toEqual([Object.keys(response).join() === "result" ? { type: "text", text: TEXT } : { type: "data", name: "look", data: response }]);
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

describe("an event or a part that the package can't read", () => {
  /** What Google signs: long, and with every sign base64 has. */
  const SIGNATURE = `sk-${"Q0FFU0lnPT0rL2FiYw".repeat(12)}/+==`;
  const carried = (natives: Obj[], carry = false): string => JSON.stringify(run(natives, carry));
  const unread = (inner: Obj): Obj[][] => [[{ author: "x", content: undefined as unknown as JsonValue, later: inner }], [ev({ content: { role: "model", parts: [{ aFuturePart: inner }] } })]];

  it("has no key in any text, whatever its members are named, and no failure's words unless the app asks", () => {
    for (const inner of [{ last_error: TEXT }, { failure: { message: TEXT, code: "E" } }, { status: "failed", reason: TEXT }] as Obj[])
      for (const natives of unread(inner)) {
        expect(carried(natives), JSON.stringify(inner)).not.toContain(WORD);
        expect(carried(natives, true), JSON.stringify(inner)).not.toContain(KEY);
      }
    const [event = [], part = []] = unread({ note: TEXT });
    expect(carried(part)).toContain(WORD);
    expect(carried(part)).not.toContain(KEY);
    // In a notice no text stands in for another: one with a key in it goes, and the notice says that something is missing.
    expect(carried(event)).not.toContain(KEY);
    expect(run(event)).toMatchObject([{ type: "ext.google.unparsed", partial: true }]);
  });

  it("a signature and a file's bytes in it stay byte for byte, in both spellings", () => {
    const bytes = "AAECAwQF".repeat(20);
    for (const [name, part] of [
      ["thoughtSignature", { aFuturePart: { a: 1 }, thoughtSignature: SIGNATURE }],
      ["thought_signature", { a_future_part: { a: 1 }, thought_signature: SIGNATURE }],
      ["thought_signature", { function_call: { id: "c", name: "f", args: {} }, thought_signature: SIGNATURE }],
    ] as Array<[string, Obj]>) {
      const out = run([ev({ content: { role: "model", parts: [part] } })]);
      const block = out.find((e) => e.type === "content.block" && Reflect.get(Object(Reflect.get(e, "block")), "type") === "provider-raw");
      expect(Reflect.get(Object(block), "block"), name).toMatchObject({ raw: { [name]: SIGNATURE } });
    }
    const native = { author: "x", parts: [{ inline_data: { data: bytes }, thought_signature: SIGNATURE }] };
    expect(run([native])[0]).toMatchObject({ native });
  });

  it("what the package has said already stays", () => {
    const [uncoded, limit] = ["ADK reported an error message without an error code. The message is left out.", "Max number of llm calls limit of 8 exceeded"];
    expect(run([{ author: "x", errorMessage: "m" }])[0]).toMatchObject({ native: { errorMessage: uncoded } });
    expect(run([{ author: "x", errorCode: "E", errorMessage: limit }])[0]).toMatchObject({ native: { errorCode: "E", errorMessage: limit } });
    const refused = "This tool call is rejected by policy engine. Reason: too large";
    expect(run([{ author: "x", content: undefined as unknown as JsonValue, parts: [{ functionResponse: { name: "f", response: { error: refused } } }] }])[0]).toMatchObject({ native: { parts: [{ functionResponse: { response: { error: refused } } }] } });
  });
});

describe("the rest of a failed result", () => {
  it("goes out without a key in it, and a result that didn't fail goes out as it is", () => {
    const rest: Obj = { detail: TEXT, stack: `Error: ${TEXT}`, nested: { list: [TEXT] }, data: TEXT, count: 3 };
    const result = JSON.stringify(done(run([call, answer({ error: "m", ...rest })])));
    expect(result).toContain(WORD);
    expect(result).not.toContain(KEY);
    for (const none of [null, false, 0, ""]) expect(done(run([call, answer({ error: none, ...rest })]))["content"]).toEqual([{ type: "data", name: "look", data: { error: none, ...rest } }]);
  });

  it("keeps a link without a user and password and without what signs it, and a file's bytes", () => {
    const bytes = "AAECAwQF".repeat(20);
    const result = done(run([call, answer({ error: "m", uri: "https://u:pw@files.example/a?signature=abc", data: bytes })]));
    expect(result["content"]).toMatchObject([{ data: { uri: "https://[removed]@files.example/a?signature=[removed]", data: bytes } }]);
  });
});

describe("a report of ADK's retry plugin", () => {
  it("keeps its other members, without a key in them", () => {
    const report: Obj = { response_type: RETRY, error_type: "Error", error_details: "m", retry_count: 2, finish_reason: "MALFORMED_FUNCTION_CALL" };
    const data = (more: Obj) => done(run([call, answer({ ...report, ...more })]))["content"];
    expect(data({})).toMatchObject([{ data: { response_type: RETRY, error_type: "Error", retry_count: 2, finish_reason: "MALFORMED_FUNCTION_CALL" } }]);
    expect(JSON.stringify(data({ note: TEXT }))).toContain(WORD);
    expect(JSON.stringify(data({ note: TEXT }))).not.toContain(KEY);
  });
});

describe("a large file in a result", () => {
  const ask = (count: number): Obj => ev({ content: { role: "model", parts: Array.from({ length: count }, (_, i) => ({ functionCall: { id: `c${i}`, name: "look", args: {} } })) } });
  const answers = (responses: Obj[]): Obj => ev({ content: { role: "user", parts: responses.map((response, i) => ({ functionResponse: { id: `c${i}`, name: "look", response } })) } });
  it("comes out of a failed tool as it is, and so do the other results of the same event", () => {
    const file = "iVBORw0K".repeat(900_000);
    const kinds: Obj[] = [{ error: "m", data: file }, { isError: true, content: [{ type: "image", mimeType: "image/png", data: file }] }, { data: file }];
    for (const large of kinds)
      for (const at of [0, 2]) {
        const n = createAdkNormalizer({ invokeId: "i" });
        const out = [ask(3), answers([0, 1, 2].map((i) => (i === at ? large : { seen: i })))].flatMap((e) => n.push(e));
        expect(out.some((e) => e.type === "error")).toBe(false);
        const results = out.flatMap((e) => (e.type === "tool.done" ? [e] : []));
        expect(results.map((e) => [e.toolCallId, e.outcome])).toEqual([0, 1, 2].map((i) => [`c${i}`, i === at && ("error" in large || "isError" in large) ? "error" : "ok"]));
        expect(JSON.stringify(results[at])).toContain(file);
      }
  });
});

describe("a result that can't be read", () => {
  it("is lost alone, and the other results of the event stay", () => {
    const broken: Obj = { isError: true };
    Object.defineProperty(broken, "data", { enumerable: true, get: () => { throw new RangeError("too long"); } });
    const part = (id: string, response: Obj): Obj => ({ functionResponse: { id, name: "look", response } });
    expect(withPublicResponses([part("c1", broken), part("c2", { seen: 2 })], { carry: false, known: new Map() })).toEqual([part("c1", { error: "The tool call failed. Details are not shown." }), part("c2", { seen: 2 })]);
  });
});

describe("what a result and a message hold beside their texts", () => {
  it("the names of members stay, whether the tool worked or failed", () => {
    const pages: Obj = { "https://files.example/a": 1, "ann@a.example": 2, "@type": "page", plain: 3 };
    expect(done(run([call, answer({ pages })]))["content"]).toEqual([{ type: "data", name: "look", data: { pages } }]);
    expect(done(run([call, answer({ error: "m", pages })]))["content"]).toMatchObject([{ data: { pages } }]);
  });
  it("the type of a file and the kind of a count stay", () => {
    const files = JSON.stringify(run([ev({ content: { role: "model", parts: [{ inlineData: { mimeType: "image/png", data: "AAAA" } }, { fileData: { mimeType: "text/plain; charset=utf-8", fileUri: "https://a.example/a.txt" } }] } })]));
    for (const type of ["image/png", "text/plain; charset=utf-8"]) expect(files).toContain(JSON.stringify(type));
    const counts = ev({ content: { role: "model", parts: [{ text: "hi" }] }, turnComplete: true, usageMetadata: { promptTokenCount: 1, responseTokenCount: 2, totalTokenCount: 3, responseTokensDetails: [{ modality: "AUDIO", tokenCount: 2 }] } });
    expect(JSON.stringify(run([counts]))).toContain('"modality":"AUDIO","tokenCount":2');
  });
});

describe("a member named for a secret in a failed result", () => {
  const given: Obj = { password: "an ordinary word", api_key: "x1", token: ["one", "two"], user: "ann", pages: [{ passwd: "abc", page: 2 }], retries: 3, note: null };
  const shown: Obj = { password: "[removed]", api_key: "[removed]", token: ["[removed]", "[removed]"], user: "ann", pages: [{ passwd: "[removed]", page: 2 }], retries: 3, note: null };
  it.each<[string, Obj, Obj]>([
    ["beside the error", { error: "m", ...given }, shown],
    ["inside another member", { error: "m", rows: [given] }, { rows: [shown] }],
    ["in what an MCP server gives", { isError: true, content: [], structuredContent: given }, shown],
  ])("has no value, %s", (_name, response, expected) => {
    expect(JSON.stringify(run([call, answer(response)]))).toContain(JSON.stringify(expected).slice(1, -1));
  });
  it("keeps its value in a result that worked", () => {
    expect(done(run([call, answer(given)]))["content"]).toEqual([{ type: "data", name: "look", data: given }]);
  });
});

describe("an address in a failed result", () => {
  const PASSWORD = ["pear", "4z8"].join("");
  it("has no login in it, and what holds a harmless text or a picture stays whole", () => {
    const picture = `data:image/png;base64,${btoa("\x89PNG\r\n" + "x".repeat(90))}`;
    const rest = { url: `https://ann:${PASSWORD}@files.example/a`, href: `//ann:${PASSWORD}@files.example/a`, plain: "data:,hello%20you", picture, docs: "https://a.example/@ann/post" };
    expect(done(run([call, answer({ error: "m", ...rest })]))["content"]).toMatchObject([{ data: { url: "https://[removed]@files.example/a", href: "[removed]", plain: rest.plain, picture, docs: rest.docs } }]);
  });
  it("keeps a long harmless text whole, beside another one", () => {
    const text = "All went well. ".repeat(70_000);
    const given = { one: `data:text/plain;base64,${btoa(text)}`, two: `data:text/plain,${encodeURIComponent(text)}` };
    expect(JSON.stringify(run([call, answer({ error: "m", ...given })])).includes(JSON.stringify(given).slice(1, -1))).toBe(true);
  });
});

describe("a signed link", () => {
  const SIGNED = "https://b.s3.amazonaws.com/a.png?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20270101&X-Amz-Signature=0123456789abcdef0123456789abcdef";
  const link = (isError: boolean) => answer({ ...(isError ? { isError } : {}), content: [{ type: "resource_link", uri: SIGNED, name: "a.png" }] });
  it("goes out of a failed tool without what signs it, and whole from one that worked", () => {
    const failed = JSON.stringify(run([call, link(true)]));
    expect(failed).toContain("https://b.s3.amazonaws.com/a.png?");
    expect(failed).not.toMatch(/AKIAIOSFODNN7EXAMPLE|0123456789abcdef/);
    expect(JSON.stringify(run([call, link(false)]))).toContain(JSON.stringify(SIGNED));
  });
});

describe("an ordinary value that a failure repeats", () => {
  it("never changes in shared state, unless it is long or stands as an error", () => {
    const failed = [call, answer({ error: "No results" })];
    const state = { label: "No results", rows: ["No results"] };
    expect(run([...failed, ev({ actions: { stateDelta: state } })]).find((e) => e.type === "state.delta")).toMatchObject({ patch: state });
    const short = "key AIzaSyD-MADEUP0123456789012345";
    expect(all(run([ev({ errorCode: "E", errorMessage: short }), ev({ actions: { stateDelta: { label: short } } })]))).not.toContain("AIzaSyD");
  });
  /** Each place where an event of ADK's holds what the package carries as it came. */
  const CARRIED: { readonly [place: string]: (text: string) => Obj } = {
    output: (text) => ev({ output: { a: [text] } }), route: (text) => ev({ route: text }), nodeInfo: (text) => ev({ nodeInfo: { path: text } }), isolationScope: (text) => ev({ isolationScope: text }),
    customMetadata: (text) => ev({ customMetadata: { k: { deep: [text] } } }), citationMetadata: (text) => ev({ citationMetadata: { citations: [{ title: text }] } }), interactionId: (text) => ev({ interactionId: text }),
    cacheMetadata: (text) => ev({ cacheMetadata: { cacheName: text } }), agentState: (text) => ev({ actions: { agentState: { a: text } } }), renderUiWidgets: (text) => ev({ actions: { renderUiWidgets: [{ id: "w", provider: "p", payload: { t: text } }] } }),
    setModelResponse: (text) => ev({ actions: { setModelResponse: { a: text } } }), partMetadata: (text) => ev({ content: { role: "model", parts: [{ text: "x", partMetadata: { a: text } }] } }),
    toolResponse: (text) => ev({ content: { role: "model", parts: [{ toolResponse: { id: "t", toolType: "X", response: { a: text } } }] } }), toolCall: (text) => ev({ content: { role: "model", parts: [{ toolCall: { id: "t", toolType: "X", args: { a: text } } }] } }),
  };
  it.each(Object.entries(CARRIED))("a copy in %s is replaced, however short, and a longer text that holds it stays", (_place, native) => {
    for (const text of ["No results", `${WORD}.`, TEXT, "x".repeat(25), "db.internal:5432", "/srv/app.js", "user=me", "me@b.example", "https://me:pw@b.example", KEY.slice(0, 24)]) {
      const failed = ev({ errorCode: "E", errorMessage: text });
      const out = JSON.stringify(run([failed, native(text)]).filter((e) => e.type !== "error"));
      expect(out).not.toContain(JSON.stringify(text));
      expect(out).toContain(REQUEST_FAILED);
      expect(JSON.stringify(run([failed, native(`${WORD} and more`)]))).toContain(`${WORD} and more`);
    }
  });
  it.each(Object.entries(CARRIED))("in %s, the same word as a failure that has the form of a code stays, and the failure's own is replaced", (_place, native) => {
    for (const text of ["failed", "http_503", "ECONNREFUSED", "x".repeat(24), "a-b"]) {
      const out = run([ev({ errorCode: "E", errorMessage: text }), native(text)]);
      expect(out.find((e) => e.type === "error")).toMatchObject({ message: REQUEST_FAILED });
      expect(JSON.stringify(out.filter((e) => e.type !== "error")), text).toContain(JSON.stringify(text));
    }
  });
  it("in the token counts by kind of a Live session: a copy is replaced, and the kind and the reason a reply ended with stay", () => {
    const live = ev({ liveSessionResumptionUpdate: { newHandle: "h" } });
    const later = (modality: string, tokenCount: string | number): Obj => ev({ usageMetadata: { promptTokenCount: 1, responseTokenCount: 2, totalTokenCount: 3, promptTokensDetails: [{ modality, tokenCount }], responseTokensDetails: [{ modality, tokenCount }] } });
    const metadata = (natives: Obj[]): string => JSON.stringify(run(natives).filter((e) => e.type === "message.metadata"));
    const failed = ev({ errorCode: "E", errorMessage: TEXT });
    const copied = metadata([live, failed, later(TEXT, TEXT)]);
    expect(copied).toContain("usageDetails");
    expect(copied).not.toContain(WORD);
    expect(copied.split(REQUEST_FAILED)).toHaveLength(5);
    expect(metadata([live, later(TEXT, 1)])).toContain(WORD);
    expect(metadata([live, failed, later("TEXT", 7)])).toContain('[{"modality":"TEXT","tokenCount":7}]');
    const reason = "A_FINISH_REASON_OF_A_LATER_VERSION";
    const next = { ...ev({ content: { role: "model", parts: [{ text: "x" }] }, finishReason: reason }), invocationId: "next" };
    expect(metadata([ev({ errorCode: "E", errorMessage: reason }), next])).toContain(`"rawFinishReason":"${reason}"`);
  });
  it("in the original of a later event too: a copy is replaced, and a word like a code stays", () => {
    const original = (text: string): string => JSON.stringify(run([ev({ errorCode: "E", errorMessage: text }), { foreign: { note: text } }]).filter((e) => e.type === "ext.google.unparsed"));
    expect(run([{ foreign: { note: "x" } }])[0]).toMatchObject({ native: { foreign: { note: "x" } } });
    expect(original("db.internal:5432")).not.toContain("db.internal");
    expect(original("failed")).toContain(`"note":"failed"`);
  });
  it("what Gemini sealed stays, though a failure says the same", () => {
    const seal = "c2VhbGVkLW1hZGUtdXA=";
    expect(JSON.stringify(run([ev({ errorCode: "E", errorMessage: seal }), ev({ customMetadata: { thoughtSignature: seal, other: seal } })]))).toContain(`"thoughtSignature":"${seal}","other":"${REQUEST_FAILED}"`);
  });
});
