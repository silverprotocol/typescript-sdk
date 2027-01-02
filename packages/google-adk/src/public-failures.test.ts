/**
 * What a client reads about a failure: the words of ADK, the runtime, a provider,
 * the app or a tool, without known forms of keys, tokens and passwords.
 */
import { AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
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
    const copies: Obj[] = [{ actions: { stateDelta: { last: { error: TEXT }, list: [TEXT] } } }, { actions: { agentState: { why: TEXT } } }, { output: { reason: TEXT } }, { output: TEXT }, { output: { error: TEXT }, content: { role: "model", parts: [{ text: JSON.stringify({ error: TEXT }) }] } }, { customMetadata: { note: TEXT } }, { nodeInfo: { path: TEXT } }];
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
    expect(all(run([call, answer({ isError: true, content: [{ type: "resource", resource: { uri, text: "x" } }] })]))).toContain("https://files.example/a?signature=[removed]");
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

describe("an event or a part that the package can't read", () => {
  /** What Google signs: long, and with every sign base64 has. */
  const SIGNATURE = `sk-${"Q0FFU0lnPT0rL2FiYw".repeat(12)}/+==`;
  const carried = (natives: Obj[]): string => JSON.stringify(run(natives));
  const unread = (inner: Obj): Obj[][] => [[{ author: "x", content: undefined as unknown as JsonValue, later: inner }], [ev({ content: { role: "model", parts: [{ aFuturePart: inner }] } })]];

  it("has no key in any text, whatever its members are named, and a failure keeps its words", () => {
    for (const inner of [{ last_error: TEXT }, { failure: { message: TEXT, code: "E" } }, { status: "failed", reason: TEXT }] as Obj[])
      for (const natives of unread(inner)) {
        expect(carried(natives), JSON.stringify(inner)).toContain(WORD);
        expect(carried(natives), JSON.stringify(inner)).not.toContain(KEY);
      }
    for (const natives of unread({ note: TEXT })) {
      expect(carried(natives)).toContain(WORD);
      expect(carried(natives)).not.toContain(KEY);
    }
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
    expect(withPublicResponses([part("c1", broken), part("c2", { seen: 2 })], { known: new Map() })).toEqual([part("c1", { error: "The tool call failed. Details can't be shown." }), part("c2", { seen: 2 })]);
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

describe("the parts beside a response", () => {
  const bytes = "AAECAwQF".repeat(20);
  const beside = (response: Obj) =>
    JSON.stringify(run([call, { ...answer(response), content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "t", response, parts: [{ fileData: { fileUri: "https://u:pw@files.example/a?signature=abc", mimeType: "image/png" } }, { inlineData: { data: bytes, mimeType: "image/png" } }] } }] } }]));
  it("are read as a text where the tool failed, but for a file's bytes, and stay as they came where it worked", () => {
    for (const response of [{ error: "m" }, { isError: true, content: [] }] as Obj[]) {
      expect(beside(response)).toContain('"https://[removed]@files.example/a?signature=[removed]"');
      expect(beside(response)).toContain(bytes);
    }
    expect(beside({ note: "done" })).toContain('"https://u:pw@files.example/a?signature=abc"');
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
  it("loses its key in the token counts by kind of a Live session too, and the kind of a count stays", () => {
    const live = ev({ liveSessionResumptionUpdate: { newHandle: "h" } });
    const counts = (modality: string): Obj => ev({ usageMetadata: { promptTokenCount: 1, responseTokenCount: 2, totalTokenCount: 3, promptTokensDetails: [{ modality, tokenCount: 1 }], responseTokensDetails: [{ modality, tokenCount: 2 }] } });
    const told = (natives: Obj[]): string => JSON.stringify(run(natives).filter((e) => e.type === "message.metadata"));
    const failed = ev({ errorCode: "E", errorMessage: TEXT });
    expect(told([live, counts(TEXT)])).toContain(WORD);
    expect(told([live, failed, counts(TEXT)])).toContain(WORD);
    expect(told([live, failed, counts(TEXT)])).not.toContain(KEY);
    expect(told([live, failed, counts("AUDIO")])).toContain('[{"modality":"AUDIO","tokenCount":2}]');
  });
  it("never changes, unless it is long or stands as an error", () => {
    const failed = [call, answer({ error: "No results" })];
    const state = { label: "No results", rows: ["No results"] };
    expect(run([...failed, ev({ actions: { stateDelta: state } })]).find((e) => e.type === "state.delta")).toMatchObject({ patch: state });
    expect(JSON.stringify(run([...failed, ev({ output: state })]).filter((e) => e.type === "content.block"))).toContain(JSON.stringify(state));
    const short = "key AIzaSyD-MADEUP0123456789012345";
    expect(all(run([ev({ errorCode: "E", errorMessage: short }), ev({ actions: { stateDelta: { label: short } } })]))).not.toContain("AIzaSyD");
  });
});
