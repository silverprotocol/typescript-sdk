/** What clients are told about a failure: its reason, and never a known key. */
import { describe, expect, it } from "vitest";
import { AgEvent, Reducer } from "@silverprotocol/core";
import { VERCEL_HOST_ERROR, createVercelNormalizer } from "./index.js";

const KEY = "sk-proj-Fake0Fake1Fake2Fake3";
const REASON = `the provider said no to ${KEY}`;
const CLEANED = "the provider said no to [removed]";

type Event = { type: string; [k: string]: unknown };
const run = (parts: readonly object[]) => {
  const n = createVercelNormalizer({ invokeId: "i" });
  const events = [{ type: "start" }, { type: "start-step", warnings: [] }, ...parts].flatMap((p) => n.push(p)).concat(n.flush());
  const fold = new Reducer();
  for (const e of events) fold.push(AgEvent.parse(e));
  return { of: (type: string) => events.find((e) => e.type === type) as Event | undefined, all: JSON.stringify([events, fold.result()]) };
};
const failure = (more: object = {}) => Object.assign(new Error(REASON), more);
const call = (more: object = {}) => ({ type: "tool-call", toolCallId: "c", toolName: "t", input: {}, ...more });
const thrown = (error: unknown) => [call(), { type: "tool-error", toolCallId: "c", toolName: "t", error }];

describe("a reason goes out without a known key", () => {
  it.each<[string, object[]]>([
    ["with a finish", [{ type: "error", error: failure() }, { type: "finish", finishReason: "error" }]],
    ["without one", [{ type: "error", error: failure() }]],
    ["a text", [{ type: "error", error: REASON }]],
    ["an object with a message", [{ type: "error", error: { error: { message: REASON } } }]],
    ["a thrown error the app passes on as it is", [{ type: VERCEL_HOST_ERROR, message: failure() }]],
    ["a text of the app's own", [{ type: VERCEL_HOST_ERROR, message: REASON }]],
  ])("a run: %s", (_name, parts) => {
    const out = run(parts);
    for (const type of ["error", "turn.error"]) expect(out.of(type)).toMatchObject({ message: CLEANED });
    expect(out.all).not.toContain(KEY);
  });

  it("a tool that throws, a tool call that can't be read, and the reason for stopping", () => {
    const [tool, invalid, stopped] = [run(thrown(failure())), run([call({ invalid: true, error: failure() })]), run([{ type: "abort", reason: REASON }])];
    expect(tool.of("tool.done")).toMatchObject({ outcome: "error", isError: true, errorText: CLEANED, content: [{ type: "text", text: CLEANED }] });
    expect(invalid.of("ext.vercel.invalid-tool-call")).toMatchObject({ toolCallId: "c", error: CLEANED });
    expect(stopped.of("turn.abort")).toMatchObject({ reason: CLEANED });
    for (const { all } of [tool, invalid, stopped]) expect(all).not.toContain(KEY);
  });

  it("what a tool server returns as its failure; a result that is no failure is not touched", () => {
    const result = (isError: boolean) => run([call({ toolMetadata: { clientName: "m" } }), { type: "tool-result", toolCallId: "c", toolName: "t", toolMetadata: { clientName: "m" }, output: { isError, content: [{ type: "text", text: REASON }] } }]);
    expect(result(true).of("tool.done")).toMatchObject({ outcome: "error", structuredContent: { content: [{ type: "text", text: CLEANED }] } });
    expect(result(true).all).not.toContain(KEY);
    expect(result(false).of("tool.done")).toMatchObject({ outcome: "ok", structuredContent: { content: [{ type: "text", text: REASON }] } });
  });

  it("an error inside a part that is sent whole, and one that is pushed in place of a part", () => {
    expect(run([{ type: "new-kind", keep: KEY, error: { message: REASON, more: { why: REASON } } }]).of("ext.vercel.frame")!["frame"]).toEqual({ type: "new-kind", keep: "[removed]", error: { message: CLEANED } });
    expect(run([failure({ config: { headers: { authorization: KEY } } })]).all).not.toContain(KEY);
  });
});

describe("a failure inside a result that counts as successful", () => {
  it("the words of the failure are cleaned, and what the server said beside them; the outcome stays", () => {
    const result = (error: unknown, more: object = { providerExecuted: true }) => run([call(more), { type: "tool-result", toolCallId: "c", toolName: "t", ...more, output: { type: "call", serverLabel: "s", name: "look", arguments: "{}", output: REASON, error } }]).of("tool.done");
    expect(result(REASON)).toMatchObject({ outcome: "ok", structuredContent: { output: CLEANED, error: CLEANED } });
    expect(result({ type: "http_error", code: 401, message: REASON })).toMatchObject({ outcome: "ok", structuredContent: { output: CLEANED, error: { type: "http_error", code: 401, message: CLEANED } } });
    expect(result(null)).toMatchObject({ outcome: "ok", structuredContent: { output: REASON, error: null } });
    expect(result(REASON, {})).toMatchObject({ outcome: "ok", structuredContent: { output: REASON, error: REASON } });
  });
});

describe("the provider's own answer, which the app turned on", () => {
  const raw = (rawValue: unknown) => (run([{ type: "raw", rawValue }]).of("ext.vercel.frame")!["frame"] as { rawValue: unknown }).rawValue;
  const HEX = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";

  it("a tool server's settings: its authorization and headers whatever they look like, and a key in its address", () => {
    const tool = { type: "mcp", server_label: "s", server_url: `https://m.example/?token=${HEX}`, authorization: HEX, headers: { "X-One": HEX, "X-Two": "a" } };
    expect(raw({ response: { tools: [tool, { type: "function", name: "f" }] } })).toEqual({
      response: { tools: [{ type: "mcp", server_label: "s", server_url: "https://m.example/?token=[removed]", authorization: "[removed]", headers: { "X-One": "[removed]", "X-Two": "[removed]" } }, { type: "function", name: "f" }] },
    });
  });

  it("known forms of keys in an error, in each provider's form; its words stay", () => {
    expect(raw({ type: "error", message: REASON, code: "c", param: null })).toEqual({ type: "error", message: CLEANED, code: "c", param: null });
    expect(raw({ type: "response.failed", response: { error: { code: "c", message: REASON } } })).toEqual({ type: "response.failed", response: { error: { code: "c", message: CLEANED } } });
    expect(raw({ type: "error", error: { type: "api_error", message: REASON } })).toEqual({ type: "error", error: { type: "api_error", message: CLEANED } });
    expect(raw({ error: { code: 400, message: REASON, status: "S" } })).toEqual({ error: { code: 400, message: CLEANED, status: "S" } });
  });

  it("what the model writes stays byte for byte, also when it explains such keys", () => {
    const words = `Send the header "Authorization: Bearer ${HEX}" and set OPENAI_API_KEY="${KEY}" in your config; http://user:pass-1@host.example works, too.`;
    for (const chunk of [{ type: "response.output_text.delta", delta: words }, { type: "content_block_delta", delta: { type: "text_delta", text: words } }, { choices: [{ delta: { content: words } }] }, { candidates: [{ content: { parts: [{ text: words }] } }] }, { type: "response.function_call_arguments.done", arguments: words }]) expect(JSON.stringify(raw(chunk))).toBe(JSON.stringify(chunk));
  });

  it("the same settings in another form go whole; absent ones stay absent", () => {
    expect(raw({ type: "mcp", authorization: { token: HEX }, headers: [["X-One", HEX]] })).toEqual({ type: "mcp", authorization: "[removed]", headers: "[removed]" });
    expect(raw({ type: "mcp", authorization: null, headers: null })).toEqual({ type: "mcp", authorization: null, headers: null });
  });

  it("everything else stays: log probabilities, members with telling names, and the words of a failure", () => {
    const answer = { choices: [{ delta: { content: "hello" }, logprobs: { content: [{ token: "hello", logprob: -0.1, top_logprobs: [{ token: "password", logprob: -9 }] }] } }], authorization: "none", headers: { a: "b" }, error: { message: "The provider said no" } };
    expect(raw(answer)).toEqual(answer);
  });
});

describe("a part this package doesn't know, with an error in it", () => {
  const HEX = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
  const held = { message: REASON, code: "E_CODE", headers: { "x-api-key": HEX }, config: { url: HEX } };
  const frame = (part: object) => run([part]).of("ext.vercel.frame")!["frame"] as { [k: string]: unknown };

  it("an error under any name that says so, at any depth; the part's other texts lose known keys", () => {
    {
      const out = frame({ type: "new-kind", lastError: held, errors: [failure({ headers: { a: HEX } }), held, REASON], errorText: REASON, deep: [{ step: { final_error: held } }], note: REASON, isError: true, errorCount: 2, error_code: "e_1" });
      for (const secret of [KEY, HEX]) expect(JSON.stringify(out)).not.toContain(secret);
      expect(out).toMatchObject({ note: CLEANED, isError: true, errorCount: 2, error_code: "e_1", lastError: { code: "E_CODE" }, deep: [{ step: { final_error: { code: "E_CODE" } } }] });
      expect(out).toMatchObject({ errorText: CLEANED, errors: [{ message: CLEANED }, { message: CLEANED }, CLEANED] });
    }
  });

  it("a known part that is not complete: its error is reduced, and what the tool was given stays", () => {
    const out = frame({ type: "tool-error", toolName: "t", input: { error: REASON }, error: held });
    expect(out["input"]).toEqual({ error: REASON });
    for (const secret of [KEY, HEX]) expect(JSON.stringify(out["error"])).not.toContain(secret);
  });

  it("without an error, only known keys and credentials by name go", () => {
    expect(frame({ type: "new-kind", note: REASON, headers: { a: "b", authorization: HEX }, isError: false, errors: null })).toEqual({ type: "new-kind", note: CLEANED, headers: { a: "b" }, isError: false, errors: null });
  });

  it("what is no part: a text alone, and a list", () => {
    const native = (v: unknown) => run([v as object]).of("ext.vercel.unparsed")!["native"];
    expect(native(REASON)).toBe(CLEANED);
    expect(native([REASON, { password: HEX, keep: 1 }])).toEqual([CLEANED, { keep: 1 }]);
  });

  it("an error in the metadata of a custom part; what the provider sealed stays", () => {
    const out = frame({ type: "custom", kind: "p.x", providerMetadata: { p: { error: held, encryptedContent: "gAAAA_sealed-1", itemId: "K" } } });
    for (const secret of [KEY, HEX]) expect(JSON.stringify(out)).not.toContain(secret);
    expect(out).toMatchObject({ kind: "p.x", providerMetadata: { p: { encryptedContent: "gAAAA_sealed-1", itemId: "K", error: { code: "E_CODE" } } } });
  });

  it("a file that could not be loaded keeps this package's own words, at the top with its status", () => {
    const error = Object.assign(new Error("Failed to download https://files.example/x: 403"), { name: "AI_DownloadError", url: "https://files.example/x", statusCode: 403 });
    expect(frame({ type: "new-kind", errors: [error] })["errors"]).toEqual([{ name: "AI_DownloadError", message: "Failed to download a file: HTTP 403" }]);
    expect(JSON.stringify(frame({ type: "new-kind", deep: { error } }))).not.toContain("files.example");
  });
});

describe("texts that a provider words beside a failure", () => {
  it("the raw finish reason and the warnings lose known keys and nothing else", () => {
    const parts = [{ type: "start-step", warnings: [{ type: "other", message: REASON }] }, { type: "finish-step", finishReason: "other", rawFinishReason: REASON, usage: {}, response: { id: "r" } }, { type: "finish", finishReason: "other", rawFinishReason: REASON, totalUsage: {} }];
    const out = run(parts);
    expect(out.all).not.toContain(KEY);
    expect(out.of("turn.done")).toMatchObject({ finishReasonRaw: CLEANED });
    expect(out.of("message.metadata")).toMatchObject({ metadata: { rawFinishReason: CLEANED } });
    expect(out.of("ext.vercel.warnings")).toMatchObject({ warnings: [{ type: "other", message: CLEANED }] });
    expect(run([{ type: "finish", finishReason: "future", totalUsage: {} }]).of("turn.done")).toMatchObject({ finishReasonRaw: "future" });
  });
});

describe("a credential in a known place goes from everything that is sent whole", () => {
  const SIGNED = "SIGNED-VALUE", TOKEN = "TOKEN-VALUE";
  const request = { type: "tool-approval-request", approvalId: "a", toolCall: { type: "tool-call", toolCallId: "c", toolName: "t", input: {} }, signature: SIGNED };
  const ui = { role: "assistant", parts: [{ type: "tool-t", state: "approval-requested", approval: { id: "a", signature: SIGNED } }] };

  it.each<[string, unknown]>([
    ["an unknown part", { type: "new-kind", messages: [{ content: [request] }, ui] }],
    ["a raw part", { type: "raw", rawValue: { input: [{ content: [request] }, ui] } }],
    ["what is no part", [{ content: [request] }, ui]],
    ["a message added during the run", { type: "steering-message", id: "m", message: { content: [request, ui] } }],
    ["the approval request of a policy", { ...request, isAutomatic: true, toolCall: { type: "tool-call", toolCallId: "c", toolName: "t", input: {}, history: [request] } }],
    ["a text's metadata", { type: "text-start", id: "0", providerMetadata: { p: { messages: [request, ui] } } }],
  ])("the signature of an approval request: %s", (_name, part) => {
    const out = run([part as object]);
    expect(out.all).not.toContain(SIGNED);
    expect(out.all).toContain('"a"');
  });

  it("in what a tool got and gave, too; the rest of it stays byte for byte", () => {
    const history = [{ content: [request, { type: "text", text: "hi" }] }, ui, { role: "assistant", parts: [{ type: "dynamic-tool", toolName: "t", approval: { id: "a", approved: true, signature: SIGNED } }] }];
    const bare = JSON.parse(JSON.stringify(history, (k, v: unknown) => (k === "signature" ? undefined : v))) as unknown;
    const m = { toolMetadata: { clientName: "m" } };
    const own = run([call({ input: { history } }), { type: "tool-result", toolCallId: "c", toolName: "t", output: { history } }]);
    const server = run([call(m), { type: "tool-result", toolCallId: "c", toolName: "t", ...m, output: { content: [], structuredContent: { history }, _meta: { history } } }]);
    for (const { all } of [own, server]) expect(all).not.toContain(SIGNED);
    expect(JSON.stringify(own.of("tool.args.assembled")!["input"])).toBe(JSON.stringify({ history: bare }));
    expect(own.of("tool.args.delta")!["delta"]).toBe(JSON.stringify({ history: bare }));
    expect(JSON.stringify(own.of("tool.done")!["structuredContent"])).toBe(JSON.stringify({ history: bare }));
  });

  it("near misses in a tool's data stay: a signature of anything else, an approval of the app's own, a credit token", () => {
    const data = { signature: SIGNED, contract: { type: "contract", signature: SIGNED, approval: { id: "7", signature: SIGNED } }, order: { approval: { id: "8", signature: SIGNED } }, step: { type: "tool-kit", approval: { signature: SIGNED } }, thought: { type: "reasoning", signature: SIGNED }, fallbackCreditToken: TOKEN, 2: "b", 1: "a" };
    const out = run([call({ input: data }), { type: "tool-result", toolCallId: "c", toolName: "t", output: data }]);
    expect(JSON.stringify(out.of("tool.args.assembled")!["input"])).toBe(JSON.stringify(data));
    expect(JSON.stringify(out.of("tool.done")!["structuredContent"])).toBe(JSON.stringify(data));
  });

  it("another signature with the same name stays", () => {
    const out = run([{ type: "new-kind", signature: SIGNED, part: { type: "reasoning", signature: SIGNED } }]);
    expect(out.of("ext.vercel.frame")).toMatchObject({ frame: { signature: SIGNED, part: { signature: SIGNED } } });
  });

  it("the provider's credit and resumption tokens, in the metadata of every kind of part", () => {
    const providerMetadata = { anthropic: { fallbackCreditToken: TOKEN, stopDetails: { fallback_credit_token: TOKEN, resumption: { token: TOKEN } }, keep: "K" } };
    const kinds: object[] = [
      ...["text", "reasoning"].flatMap((k) => [{ type: `${k}-start`, id: k, providerMetadata }, { type: `${k}-delta`, id: k, text: "", providerMetadata }, { type: `${k}-delta`, id: k, text: "a", providerMetadata }, { type: `${k}-end`, id: k, providerMetadata, citations: [{ source: { type: "source", sourceType: "document", id: "d", providerMetadata } }] }]),
      { type: "tool-input-start", id: "c", toolName: "t", providerMetadata }, { type: "tool-input-end", id: "c", providerMetadata }, call({ providerMetadata }), { type: "tool-result", toolCallId: "c", toolName: "t", output: "x", providerMetadata }, { type: "tool-error", toolCallId: "d", toolName: "t", error: "x", providerMetadata },
      { type: "source", sourceType: "url", id: "s", url: "https://x.example", providerMetadata }, { type: "file", file: { base64: "", mediaType: "a/b" }, providerMetadata }, { type: "reasoning-file", file: { base64: "", mediaType: "a/b" }, providerMetadata }, { type: "custom", kind: "p.k", providerMetadata }, { type: "new-kind", providerMetadata },
      { type: "finish-step", finishReason: "stop", usage: {}, response: { id: "r" }, providerMetadata },
    ];
    const out = run(kinds);
    expect(out.all).not.toContain(TOKEN);
    expect(out.of("text.start")).toMatchObject({ providerMetadata: { anthropic: { keep: "K" } } });
  });
});

describe("the code of an error", () => {
  const codes = (code: unknown) => {
    const out = run([{ type: "error", error: failure({ code, isRetryable: true }) }]);
    expect(out.of("turn.error")).toMatchObject({ retriable: true });
    return [out.of("error")!["code"], out.of("turn.error")!["code"]];
  };
  it.each([["rate_limit_exceeded", "rate_limit_exceeded"], ["ECONNREFUSED", "ECONNREFUSED"], [429, "429"]])("%s goes out", (code, sent) => {
    expect(codes(code)).toEqual([sent, sent]);
  });
  it.each([["a sentence", "not a code"], ["a long word", "x".repeat(65)], ["a key", KEY], ["an object", {}], ["no number", NaN]])("%s does not", (_name, code) => {
    expect(codes(code)).toEqual([undefined, undefined]);
  });
});

describe("forms of a key that a text can hold", () => {
  const WORD = "Fake0Fake1Fake2Fake3";
  it.each([
    ["a scheme of its own", `denied, Authorization: ApiKey ${WORD}`],
    ["a scheme with parts", `Authorization: AWS4-HMAC-SHA256 Credential=${WORD}/x, Signature=${WORD}`],
    ["a setting's name", `OPENAI_API_KEY=${WORD} is not valid`],
    ["a setting's name and a colon", `ANTHROPIC_API_KEY: ${WORD}`],
    ["headers in pairs", `headers: [["authorization","${WORD}"],["x-api-key","${WORD}"]]`],
    ["headers in a row", `rawHeaders: [ 'Authorization', '${WORD}', 'X-Api-Key', '${WORD}' ]`],
    ["values in a list", `{"authorization":["${WORD}"],"x-api-key":["${WORD}"]}`],
  ])("%s: in an error's text, a tool's and an error in the provider's own answer", (_name, said) => {
    for (const parts of [[{ type: "error", error: new Error(said) }], thrown(new Error(said)), [{ type: "raw", rawValue: { error: { message: said } } }]]) expect(run(parts).all).not.toContain(WORD);
  });
});

describe("known forms of keys in what a provider writes beside the answer", () => {
  const FORMS = ["sk-proj-Fake0Fake1Fake2Fake3Fake4Fake5", "sk-ant-api03-Fake0Fake1Fake2Fake3Fake4Fake5", "AIzaSyFake0Fake1Fake2Fake3Fake4Fake567890"];
  const go = (parts: readonly object[]) => run(parts).all;
  const refusal = (stopDetails: object) => [{ type: "text-start", id: "0" }, { type: "text-end", id: "0" }, { type: "finish-step", finishReason: "content-filter", rawFinishReason: "refusal", usage: {}, response: { id: "r", modelId: "m" }, providerMetadata: { anthropic: { stopDetails } } }];
  const details = (parts: readonly object[]) => (run(parts).of("message.metadata") as unknown as { metadata: { stopDetails: object } }).metadata.stopDetails;

  it.each(FORMS)("the details of a refusal: %s goes, and nothing else", (key) => {
    const said = { type: "refusal", category: "bio", explanation: `It quotes ${key} here.`, recommendedModel: "m", token: "a word", deep: [{ password: "p", more: key }] };
    expect(go(refusal(said))).not.toContain(key);
    expect(details(refusal(said))).toEqual({ ...said, explanation: "It quotes [removed] here.", deep: [{ password: "p", more: "[removed]" }] });
  });

  it("a key or a signed token of any length goes, alone in its member too", () => {
    const token = (length: number): string => `eyJhbGciOiJIUzI1NiJ9.${"eyJGYWtlIjoiMSJ9Ab".repeat(length / 18)}.${"Zm9vYmFy0Ab-_".repeat(4)}`;
    for (const length of [150, 324, 400, 900, 5_000, 20_000]) {
      for (const key of [token(length), `sk-${"Fake0Fake1".repeat(length / 10)}`, `sk-proj-${"Fa-ke_0Fake1".repeat(length / 12)}`]) {
        for (const text of [key, `see ${key}`]) expect(JSON.stringify(details(refusal({ type: "refusal", explanation: text, list: [text] }))), `${length} ${key.slice(0, 9)}`).not.toMatch(/Fake|eyJ|Zm9v/);
      }
    }
  });

  it("without a key they come out byte for byte, a sealed value too", () => {
    const said = { type: "refusal", explanation: "The request asks for it, see https://a.example/policy?x=1#sk.", category: null, signature: `Ev${"aB3+/sk-Zz9_".repeat(60)}==`, n: 1 };
    expect(JSON.stringify(details(refusal(said)))).toBe(JSON.stringify(said));
  });

  const PLACES: [string, (metadata: object) => object[]][] = [
    ["a text's start", (providerMetadata) => [{ type: "text-start", id: "0", providerMetadata }]],
    ["a text's end", (providerMetadata) => [{ type: "text-start", id: "0" }, { type: "text-end", id: "0", providerMetadata }]],
    ["an empty piece of a text", (providerMetadata) => [{ type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: "", providerMetadata }]],
    ["a source", (providerMetadata) => [{ type: "source", sourceType: "url", id: "s", url: "https://a.example", providerMetadata }]],
    ["a file", (providerMetadata) => [{ type: "file", file: { base64: "aGk=", mediaType: "image/png" }, providerMetadata }]],
    ["a file of the thinking", (providerMetadata) => [{ type: "reasoning-file", file: { base64: "aGk=", mediaType: "image/png" }, providerMetadata }]],
    ["an approval that a policy asked for", (providerMetadata) => [{ type: "tool-approval-request", approvalId: "a", isAutomatic: true, toolCall: call({ providerMetadata }) }]],
    ["an approval that a policy gave", (providerMetadata) => [{ type: "tool-approval-response", approvalId: "a", approved: true, toolCall: call({ providerMetadata }) }]],
  ];
  /** The metadata, wherever it stands in the events. */
  const found = (parts: object[]): string => {
    const out: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v !== "object" || v === null) return;
      for (const [k, x] of Object.entries(v)) (k === "providerMetadata" ? out.push(JSON.stringify(x)) : walk(x));
    };
    const n = createVercelNormalizer();
    walk([{ type: "start" }, { type: "start-step", warnings: [] }, ...parts].flatMap((p) => n.push(p)));
    return [...new Set(out)].join();
  };

  it.each(PLACES)("%s: known forms go from the metadata, at any depth and under any name", (_, at) => {
    for (const key of FORMS) {
      const said = found(at({ p: { note: `see ${key}`, url: `https://api.example/x?key=${key}`, deep: [{ sign: key, token: "a word" }] } }));
      expect(said).not.toContain(key);
      expect(said).toContain('"note":"see [removed]"');
      expect(said).toContain('"token":"a word"'); // no member goes by its name
    }
  });

  it.each(PLACES)("%s: what a provider needs back stays byte for byte", (_, at) => {
    // Letters that look like the beginning of a key are in them on purpose.
    const [seal, short] = [`gAAAAAB${"x7Yq-sk-Fake0Fake1Fake2Fake3Zk_".repeat(40)}`, "Ev/sk-ant-aB3+Zz9=="];
    const metadata = {
      openai: { itemId: "msg_0a1b2c", phase: "final_answer", reasoningEncryptedContent: seal, annotations: [{ type: "file_citation", file_id: "f", filename: `notes ${FORMS[0]}.txt` }] },
      anthropic: { signature: seal, redactedData: short, caller: { type: "code_execution_20260120", toolId: "srvtoolu_1" }, citations: [{ type: "char_location", cited_text: `the document says ${FORMS[1]}`, document_title: "D", encrypted_index: seal }] },
      google: { thoughtSignature: seal, serverToolCallId: "s", page_token: "next", session_token: "s" },
      record: { signature: JSON.stringify({ id: "rs_1", token: "t", link: `https://a.example/?key=${FORMS[2]}`, text: `a b ${FORMS[0]}` }) },
      openrouter: { reasoning_details: [{ type: "reasoning.encrypted", data: seal }, { type: "reasoning.text", signature: seal }] },
    };
    expect(found(at(metadata))).toBe(JSON.stringify(metadata));
  });

  it("a member that the package doesn't know, beside what it knows", () => {
    const [key] = FORMS as [string];
    for (const part of [{ type: "file", file: { base64: "aGk=", mediaType: "image/png", more: key } }, { type: "reasoning-file", file: { base64: "aGk=", mediaType: "image/png" }, more: { a: [key] } }, { type: "steering-message", id: "m", message: { role: "user", content: "x" }, more: key }, { type: "tool-approval-request", approvalId: "a", isAutomatic: true, toolCall: call({ more: key }), more: key }]) {
      const { all } = run([part]);
      expect(all, part.type).not.toContain(key);
      expect(all, part.type).toContain("[removed]");
    }
  });

  describe("a tool that the provider runs, whose failure comes as a result", () => {
    const [KEY] = FORMS as [string];
    /** What the SDK gives when the provider's package doesn't mark the failure. */
    const result = (output: unknown, more: object = { providerExecuted: true }) => {
      const { all, of } = run([call({ ...more }), { type: "tool-result", toolCallId: "c", toolName: "t", input: {}, ...more, output }]);
      return { all, done: of("tool.done")! };
    };
    const words = { message: `no access with ${KEY}`, password: "hunter2" };
    /** With the form of a key at its beginning, by chance within a long run, and plain. */
    const SEALS = [`sk-proj-${"Fake0".repeat(80)}`, `gAAAAAB${"x7Yq-sk-proj-Fake0Fake1Fake2Fake3Fake4_".repeat(20)}`, `${"QUJDREVG".repeat(40)}==`];
    const FAILURES: [string, object | object[]][] = [
      ["marked as MCP does", { isError: true, content: [{ type: "text", text: words.message }], ...words }],
      ["marked as Google's API does", { is_error: true, ...words }],
      ["named an error by its type", { type: "web_search_tool_result_error", errorCode: "unavailable", ...words }],
      ["with an `error` that is a text", { error: words.message, items: [] }],
      ["with an `error` that is an object", { error: { type: "http_error", code: 500, ...words }, items: [] }],
      ["one of several results", [{ url: "https://a.example" }, { url: "https://b.example", error: { ...words } }]],
    ];

    it.each(FAILURES)("%s: clients get the words, less keys and named credentials", (_, output) => {
      const { all, done } = result(output);
      for (const secret of [KEY, "hunter2"]) expect(all).not.toContain(secret);
      expect(all).toContain("no access with [removed]");
      expect(done["outcome"]).toBe("ok");
    });

    it.each(FAILURES)("%s: what the provider signed or sealed in it stays byte for byte", (_, output) => {
      for (const seal of SEALS) {
        const sealed = { signature: seal, thoughtSignature: seal, encrypted_content: seal, thought_signature: seal, encrypted_index: seal, encryptedStdout: seal, nested: [{ encryptedContent: seal, note: KEY }] };
        const with_ = Array.isArray(output) ? output.map((one: { error?: object }) => (one.error === undefined ? one : { ...one, error: { ...one.error, ...sealed } })) : "error" in output && typeof (output as { error: unknown }).error === "object" ? { ...output, error: { ...(output as { error: object }).error, ...sealed } } : "error" in output ? { ...output, error: { ...sealed, message: words.message } } : { ...output, ...sealed };
          const { done, all } = result(with_);
          const at = done["structuredContent"] as { [k: string]: unknown } & { error?: object }[];
          const got = (Array.isArray(at) ? at[1]!.error : ("error" in at ? at["error"] : at)) as { [k: string]: unknown };
          expect(got).toMatchObject({ signature: seal, thoughtSignature: seal, encrypted_content: seal, thought_signature: seal, encrypted_index: seal, encryptedStdout: seal, nested: [{ encryptedContent: seal }] });
          expect(all).not.toContain("hunter2");
          expect((got["nested"] as { note: string }[])[0]!.note).not.toContain(KEY);
      }
    });

    it("a hosted server's failure keeps its sealed values, too", () => {
      for (const seal of SEALS) expect(result({ type: "call", serverLabel: "s", name: "look", arguments: "{}", output: { signature: seal, text: KEY }, error: { message: words.message, signature: seal } }).done["structuredContent"]).toMatchObject({ output: { signature: seal, text: "[removed]" }, error: { signature: seal } });
    });

    it("keeps its kind and its code, and a failure that has no words stays as it is", () => {
      expect(result(FAILURES[2]![1]).done["structuredContent"]).toMatchObject({ type: "web_search_tool_result_error", errorCode: "unavailable", message: "no access with [removed]" });
      const bash = { type: "bash_code_execution_tool_result_error", error_code: "unavailable" };
      expect(result(bash).done["structuredContent"]).toEqual(bash);
    });

    it.each([
      ["Anthropic", { type: "bash_code_execution_result", stdout: `out KEY`, stderr: `err KEY`, return_code: 1, content: [] }, { return_code: 0 }],
      ["OpenAI, an exit code", { output: [{ stdout: "out KEY", stderr: "", outcome: { type: "exit", exitCode: 2 } }] }, { output: [{ stdout: "out KEY", stderr: "", outcome: { type: "exit", exitCode: 0 } }] }],
      ["OpenAI, out of time", { output: [{ stdout: "", stderr: "err KEY", outcome: { type: "timeout" } }] }, { output: [{ stdout: "", stderr: "err KEY", outcome: { type: "exit", exitCode: 0 } }] }],
      ["Google", { outcome: "OUTCOME_FAILED", output: "err KEY" }, { outcome: "OUTCOME_OK" }],
      ["Google, out of time", { outcome: "OUTCOME_DEADLINE_EXCEEDED", output: "err KEY" }, { outcome: "OUTCOME_OK" }],
    ] as [string, object, object][])("a program that failed (%s): what it printed stays, less keys; one that ran well is not touched", (_, failed, well) => {
      const [bad, good] = [failed, { ...failed, ...well }].map((o) => JSON.parse(JSON.stringify(o).replaceAll("KEY", KEY)) as object) as [object, object];
      expect(JSON.stringify(result(bad).done["structuredContent"])).toBe(JSON.stringify(failed).replaceAll("KEY", "[removed]"));
      expect(result(good).done["structuredContent"]).toEqual(good);
    });

    /** A key alone, one filled up like base64, and words: under the name of a sealed value they are none. */
    const PLAIN = [KEY, `${KEY}==`, `the key is ${KEY}`];
    const NAMES = ["signature", "thoughtSignature", "thought_signature", "encrypted_content", "encryptedContent", "encrypted_stdout", "encryptedIndex", "encrypted_new"];
    it.each(NAMES)("`%s` keeps no secret whole that is not sealed, wherever it stands in a failure", (name) => {
      for (const plain of PLAIN) {
        const held = { [name]: plain, nested: [{ [name]: plain }] };
        for (const output of [{ isError: true, ...held }, { type: "x_error", ...held }, { error: { message: "no", ...held } }, [{ error: held }], { stdout: "a", return_code: 1, ...held }, { output: [{ stdout: "a", outcome: { type: "timeout" }, ...held }] }, { type: "call", serverLabel: "s", name: "look", output: held, error: { message: "no", ...held } }])
          expect(result(output).all, JSON.stringify(output)).not.toContain(KEY);
      }
    });

    it("a password that somebody encrypted is one all the same", () => {
      const secret = "QUJDREVGR0hJSktMTU5PUA==";
      expect(result({ isError: true, encrypted_password: secret, error: { message: "no", encryptedApiKey: secret } }).all).not.toContain(secret);
    });

    it("sealed output of a failed program goes back unchanged, and so does what is sealed in its error", () => {
      const sealed = { signature: SEALS[0], encrypted_stdout: SEALS[0], encryptedIndex: SEALS[1] };
      const output = { type: "encrypted_code_execution_result", ...sealed, stderr: "", return_code: 1, content: [sealed] };
      expect(result(output).done["structuredContent"]).toEqual(output);
      expect(result({ ...output, error: { message: KEY, ...sealed } }).done["structuredContent"]).toMatchObject({ ...sealed, content: [sealed], error: sealed });
    });

    it("a result without such a mark stays byte for byte, a failure that nothing marks among them", () => {
      for (const output of [{ action: { type: "search", query: KEY }, sources: [{ type: "url", url: `https://a.example/${KEY}` }] }, { error: null, a: KEY }, { error: "", isError: false }, { type: "code_execution_result", stdout: KEY, stderr: "", return_code: 0 }, [{ url: "https://a.example", status: "error" }], `failed: ${KEY}`, null, 7])
        expect(JSON.stringify(result(output).done["structuredContent"])).toBe(JSON.stringify(output));
    });

    it("the app's own tool is not touched", () => {
      for (const [, output] of FAILURES) expect(result(output, {}).done["structuredContent"]).toEqual(output);
    });

    it("the same failure that the SDK knows for one closes as an error", () => {
      const { all, of } = run([call({ providerExecuted: true }), { type: "tool-error", toolCallId: "c", toolName: "t", input: {}, providerExecuted: true, error: words }]);
      expect(of("tool.done")).toMatchObject({ outcome: "error", errorText: "no access with [removed]" });
      for (const secret of [KEY, "hunter2"]) expect(all).not.toContain(secret);
    });
  });

  it("what the app, the model and a page wrote stays in such a frame", () => {
    const [key] = FORMS as [string];
    const parts = [{ type: "steering-message", id: "m", message: { role: "user", content: key } }, { type: "tool-approval-response", approvalId: "a", approved: false, reason: `because ${key}`, toolCall: call({ input: { a: key }, title: key }) }, { type: "source", sourceType: "url", id: "s", url: `https://a.example/${key}`, title: key }];
    for (const part of parts) expect(JSON.stringify(run([part]).of("ext.vercel.frame")!["frame"]), part.type).toBe(JSON.stringify("url" in part ? { ...part, url: part.url!.replace(key, "[removed]") } : "reason" in part ? { ...part, reason: "because [removed]" } : part)); // an address is no content, and the words of a refusal are read as an error text is
  });

  it("one event reads only so much of long texts in all its metadata", () => {
    const long = `data:text/plain,${"word ".repeat(60_000)}${FORMS[0]}`;
    const said = JSON.parse(found([{ type: "text-start", id: "0", providerMetadata: { p: { list: Array.from({ length: 60 }, () => long) } } }])) as { p: { list: string[] } };
    expect(said.p.list.map((x) => (x === long.replace(FORMS[0]!, "[removed]") ? "read" : x))).toEqual([...Array<string>(3).fill("read"), ...Array<string>(57).fill("[removed]")]);
  });
});
