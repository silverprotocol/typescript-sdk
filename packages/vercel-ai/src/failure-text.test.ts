/** What clients are told about a failure: a fixed text, or the reason when the app asks for it, and never a known key. */
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { AgEvent, REQUEST_FAILED, Reducer, TOOL_FAILED } from "@silverprotocol/core";
import { VERCEL_HOST_ERROR, createVercelNormalizer, type VercelNormalizerOptions } from "./index.js";

const KEY = "sk-proj-Fake0Fake1Fake2Fake3";
const REASON = `the provider said no to ${KEY}`;
const CLEANED = "the provider said no to [removed]";
const [REQUEST, TOOL] = [REQUEST_FAILED, TOOL_FAILED];
const WITH_REASONS = { carryErrorText: true };
/** What a part this package can't read looks like when it goes out. */
const WHOLE = { carryOriginal: true };

type Event = { type: string; [k: string]: unknown };
const run = (parts: readonly object[], options: VercelNormalizerOptions = {}) => {
  const n = createVercelNormalizer({ invokeId: "i", ...options });
  const events = [{ type: "start" }, { type: "start-step", warnings: [] }, ...parts].flatMap((p) => n.push(p)).concat(n.flush());
  const fold = new Reducer();
  for (const e of events) fold.push(AgEvent.parse(e));
  const all = JSON.stringify([events, fold.result()]);
  return { of: (type: string) => events.find((e) => e.type === type) as Event | undefined, all };
};
const failure = (more: object = {}) => Object.assign(new Error(REASON), more);
const call = (more: object = {}) => ({ type: "tool-call", toolCallId: "c", toolName: "t", input: {}, ...more });
const thrown = (error: unknown) => [call(), { type: "tool-error", toolCallId: "c", toolName: "t", error }];

/** What a tool gave, where it is no text: the one `data` block of its result, which has no second copy of it. */
const valueOf = (done: object): unknown => {
  expect(done).toMatchObject({ content: [{ type: "data" }] });
  expect(done).not.toHaveProperty("structuredContent");
  const { content } = done as { content: { data?: unknown }[] };
  expect(content).toHaveLength(1);
  return content[0]!.data;
};

describe("a failure the framework words", () => {
  it.each<[string, object[]]>([
    ["with a finish", [{ type: "error", error: failure() }, { type: "finish", finishReason: "error" }]],
    ["without one", [{ type: "error", error: failure() }]],
    ["a text", [{ type: "error", error: REASON }]],
    ["an object with a message", [{ type: "error", error: { error: { message: REASON } } }]],
    ["a thrown error the app passes on as it is", [{ type: VERCEL_HOST_ERROR, message: failure() }]],
    ["a thrown error the app marks and pushes itself", [failure({ type: VERCEL_HOST_ERROR })]],
    ["the same with a class and members of its own", [Object.assign(new TypeError(REASON), { type: VERCEL_HOST_ERROR, url: `https://x.example/?key=${KEY}`, responseBody: REASON })]],
    ["the same from another realm", [runInNewContext("Object.assign(new Error(reason), { type })", { reason: REASON, type: VERCEL_HOST_ERROR }) as object]],
  ])("a run: %s", (_name, parts) => {
    const [off, on] = [run(parts), run(parts, WITH_REASONS)];
    for (const type of ["error", "turn.error"]) {
      expect(off.of(type)).toMatchObject({ message: REQUEST });
      expect(on.of(type)).toMatchObject({ message: CLEANED });
    }
    expect(off.all).not.toContain("provider said");
    for (const { all } of [off, on]) expect(all).not.toContain(KEY);
  });

  it("a tool that throws: the error text and its copy in the content; the outcome stays", () => {
    const [off, on] = [run(thrown(failure())), run(thrown(failure()), WITH_REASONS)];
    expect(off.of("tool.done")).toMatchObject({ outcome: "error", isError: true, errorText: TOOL, content: [{ type: "text", text: TOOL }] });
    expect(on.of("tool.done")).toMatchObject({ outcome: "error", isError: true, errorText: CLEANED, content: [{ type: "text", text: CLEANED }] });
    expect(off.all).not.toContain("provider said");
    for (const { all } of [off, on]) expect(all).not.toContain(KEY);
  });

  it("a tool call that can't be read", () => {
    const parts = [call({ invalid: true, error: failure() })];
    expect(run(parts).of("ext.vercel.invalid-tool-call")).toMatchObject({ toolCallId: "c", error: "The request failed. Details are not shown." });
    expect(run(parts, WITH_REASONS).of("ext.vercel.invalid-tool-call")).toMatchObject({ error: CLEANED });
  });

  it("an error inside a part that is sent whole: only the error is replaced, its code stays", () => {
    const part = { type: "new-kind", keep: 1, error: failure({ code: "E_CODE", url: `https://x.example/?key=${KEY}` }) };
    const [off, on] = [run([part], WHOLE), run([part], { ...WITH_REASONS, ...WHOLE })];
    expect(off.of("ext.vercel.unparsed")!["native"]).toEqual({ type: "new-kind", keep: 1, error: { name: "Error", message: REQUEST, code: "E_CODE" } });
    expect(on.of("ext.vercel.unparsed")!["native"]).toEqual({ type: "new-kind", keep: 1, error: { name: "Error", message: CLEANED, code: "E_CODE" } });
    const data = { type: "new-kind", error: { message: REASON, more: { why: REASON } } };
    expect(run([data], WHOLE).of("ext.vercel.unparsed")!["native"]).toEqual({ type: "new-kind", error: { message: REQUEST } });
    expect(run([data], { ...WITH_REASONS, ...WHOLE }).of("ext.vercel.unparsed")!["native"]).toEqual({ type: "new-kind", error: { message: CLEANED } });
  });

  it("an error that is pushed in place of a part", () => {
    const error = failure({ name: "TypeError", config: { headers: { authorization: KEY } } });
    expect(run([error], WHOLE).of("ext.vercel.unparsed")!["native"]).toEqual({ name: "TypeError", message: REQUEST });
    expect(run([error], { ...WITH_REASONS, ...WHOLE }).of("ext.vercel.unparsed")!["native"]).toEqual({ name: "TypeError", message: CLEANED });
    expect(run([failure({ name: KEY })], WHOLE).of("ext.vercel.unparsed")!["native"]).toEqual({ name: "Error", message: REQUEST });
  });

  it("an error object at any other place, such as one a tool returns: its code, and its words only with the option", () => {
    const parts = [call(), { type: "tool-result", toolCallId: "c", toolName: "t", output: { ok: false, error: failure({ code: "E_CODE", request: { authorization: KEY } }) } }];
    expect(valueOf(run(parts).of("tool.done")!)).toEqual({ ok: false, error: { name: "Error", code: "E_CODE" } });
    expect(valueOf(run(parts, WITH_REASONS).of("tool.done")!)).toEqual({ ok: false, error: { name: "Error", message: CLEANED, code: "E_CODE" } });
  });

  it("a text that is the code itself stays", () => {
    expect(run([{ type: "error", error: { message: "server_error", code: "server_error" } }]).of("turn.error")).toMatchObject({ message: "server_error", code: "server_error" });
    expect(run([{ type: "error", error: { message: KEY, code: KEY } }]).of("turn.error")).toEqual({ type: "turn.error", seq: expect.any(Number), turnId: "turn_i_1", message: REQUEST });
  });

  it("false is the same as nothing", () => {
    const parts = [...thrown(failure()), { type: "error", error: failure() }];
    expect(run(parts, { carryErrorText: false }).all).toBe(run(parts).all);
  });
});

describe("what always goes out", () => {
  it("a text of the app's own, cleaned: its message for a failed run and its reason for stopping", () => {
    for (const options of [{}, WITH_REASONS]) {
      const failed = run([{ type: VERCEL_HOST_ERROR, message: `Please try again. ${KEY}` }], options);
      for (const type of ["error", "turn.error"]) expect(failed.of(type)).toMatchObject({ message: "Please try again. [removed]" });
      expect(run([{ type: "abort", reason: `Stopped by the user ${KEY}` }], options).of("turn.abort")).toMatchObject({ reason: "Stopped by the user [removed]" });
    }
  });

  it("what a tool server returns as its failure, cleaned; a result that is no failure is not touched", () => {
    const result = (isError: boolean) => [call({ toolMetadata: { clientName: "m" } }), { type: "tool-result", toolCallId: "c", toolName: "t", toolMetadata: { clientName: "m" }, output: { isError, content: [{ type: "text", text: REASON }], structuredContent: { why: REASON } } }];
    for (const options of [{}, WITH_REASONS]) {
      expect(run(result(true), options).of("tool.done")).toMatchObject({ outcome: "error", content: [{ type: "text", text: CLEANED }], structuredContent: { why: CLEANED } });
      expect(run(result(false), options).of("tool.done")).toMatchObject({ outcome: "ok", content: [{ type: "text", text: REASON }], structuredContent: { why: REASON } });
    }
  });

  it("this package's own text for a file that could not be loaded", () => {
    const error = Object.assign(new Error("Failed to download https://files.example/x: 403"), { name: "AI_DownloadError", url: "https://files.example/x", statusCode: 403 });
    for (const options of [{}, WITH_REASONS]) {
      expect(run([{ type: "error", error }], options).of("turn.error")).toMatchObject({ message: "Failed to download a file: HTTP 403" });
      expect(run(thrown(error), options).of("tool.done")).toMatchObject({ errorText: "Failed to download a file: HTTP 403" });
    }
  });
});

describe("the words of a failure that stand again in a later part", () => {
  const meta = { providerMetadata: { openai: { type: REASON }, google: { thought: REASON } } };
  const M = { toolMetadata: { clientName: "m" } };
  const LATER = [
    { type: "text-start", id: "9", ...meta }, { type: "text-end", id: "9", citations: [{ source: { type: "source", sourceType: "document", id: "s", title: REASON }, citedText: "a" }] },
    { type: "custom", kind: "google.processing_call", ...meta }, { type: "raw", rawValue: { a: [{ note: REASON }] } },
    { type: "tool-approval-response", approvalId: "a", approved: false, reason: REASON, toolCall: call() }, { type: "made-up", note: REASON },
    { type: "tool-result", toolCallId: "m", toolName: "t", ...M, output: { content: [{ type: "made-up", note: REASON }], _meta: { a: REASON } } },
    { type: "finish-step", finishReason: "stop", usage: {}, response: {}, providerMetadata: { anthropic: { stopDetails: { type: "refusal", explanation: REASON } } } },
  ];
  const failures: [string, object[]][] = [
    ["a run", [{ type: "error", error: new Error(REASON) }]],
    ["a tool", [call(), { type: "tool-error", toolCallId: "c", toolName: "t", error: new Error(REASON) }]],
    ["a call that can't be read", [call({ invalid: true, error: new Error(REASON) })]],
    ["a call on a provider's server", [call({ providerExecuted: true }), { type: "tool-result", toolCallId: "c", toolName: "t", providerExecuted: true, output: { type: "call", serverLabel: "s", error: REASON } }]],
  ];
  it.each(failures)("%s: a part that is only passed on doesn't repeat them, and the events are otherwise the same", (_, failure) => {
    const all = (parts: object[], options: VercelNormalizerOptions) => { const n = createVercelNormalizer({ invokeId: "i", carryOriginal: true, ...options }); return [{ type: "start" }, { type: "start-step", warnings: [] }, ...parts].flatMap((p) => n.push(p as never)).concat(n.flush()); };
    const [off, on] = [all([...failure, ...LATER], {}), all([...failure, ...LATER], { carryErrorText: true })];
    expect(JSON.stringify(off)).not.toContain(CLEANED);
    expect(JSON.stringify(off)).not.toContain("provider said");
    expect(JSON.stringify(on).split(CLEANED).length).toBeGreaterThan(8);
    expect(off.map((e) => [e.type, e.seq, ...Object.keys(e)])).toEqual(on.map((e) => [e.type, e.seq, ...Object.keys(e)]));
    // Without a failure before them the same parts go out as they came.
    expect(JSON.stringify(all(LATER, {}))).toContain(CLEANED);
  });
  it.each([
    ["failed", true], ["http_503", true], ["ECONNREFUSED", true], ["a".repeat(24), true],
    ["a".repeat(25), false], ["db.internal:5432", false], ["https://me:pass@db.example/x", false], ["/srv/app/x.ts", false], ["host=db1", false], ["me@example.org", false], ["two words", false], ["AKIAABCDEFGH23456789", false],
  ])("a failure that says only %s: an equal text in a later part stays: %s", (text, stays) => {
    for (const failure of [[{ type: "error", error: new Error(text) }], [call(), { type: "tool-error", toolCallId: "c", toolName: "t", error: new Error(text) }]]) {
      const n = createVercelNormalizer({ carryOriginal: true });
      const first = failure.flatMap((p) => n.push(p as never));
      expect(JSON.stringify(first)).not.toContain(JSON.stringify(text)); // where it stands as the failure it's always replaced
      const later = [{ type: "raw", rawValue: { state: text } }, { type: "made-up", state: text }].flatMap((p) => n.push(p as never));
      const values = later.map((e) => (e as unknown as { frame?: { rawValue: { state: string } }; native?: { state: string } })).map((e) => e.frame?.rawValue.state ?? e.native?.state);
      expect(values[0]).toBe(stays ? text : REQUEST);
      expect(values[1]).toBe(stays ? text : text.startsWith("AKIA") ? "[removed]" : REQUEST);
    }
  });
  it("a message that the app adds during the run is its own and stays whole", () => {
    const message = { role: "user", content: "no such file" };
    const n = createVercelNormalizer();
    const events = [{ type: "error", error: new Error("no such file") }, { type: "steering-message", id: "m", message, stepNumber: 1 }].flatMap((p) => n.push(p as never));
    expect(events.at(-1)).toMatchObject({ type: "ext.vercel.frame", frame: { message } });
  });
  it("plain words in the place of a sealed value are none", () => {
    const at = (parts: object[], said = true) => { const n = createVercelNormalizer({ carrySummary: true }); return JSON.stringify([...(said ? [{ type: "error", error: new Error(REASON) }] : []), ...parts].flatMap((p) => n.push(p as never)).slice(said ? 1 : 0)); };
    const summary = { providerMetadata: { anthropic: { type: "compaction", signature: REASON } } };
    for (const parts of [
      [{ type: "reasoning-start", id: "1" }, { type: "reasoning-end", id: "1", providerMetadata: { anthropic: { signature: REASON } } }],
      [call({ providerMetadata: { google: { thoughtSignature: REASON } } })],
      [{ type: "text-start", id: "1", ...summary }, { type: "text-delta", id: "1", text: "a" }, { type: "text-end", id: "1", ...summary }],
    ]) expect([at(parts).includes("provider said"), at(parts, false).includes("provider said")]).toEqual([false, true]);
  });
  it("a sealed value that equals them stays, a longer text that only holds them too", () => {
    const seal = "Q".repeat(40) + "abcd1234";
    const n = createVercelNormalizer();
    const events = [{ type: "error", error: new Error(seal) }, { type: "text-start", id: "1", providerMetadata: { google: { thoughtSignature: seal }, openai: { phase: seal, type: `${seal} and more` } } }].flatMap((p) => n.push(p as never));
    expect(events.at(-1)).toMatchObject({ providerMetadata: { google: { thoughtSignature: seal }, openai: { phase: REQUEST, type: `${seal} and more` } } });
  });
});

describe("a failure inside a result that counts as successful", () => {
  // The shape of @ai-sdk/openai for a call to a tool server that OpenAI runs.
  const server = (error: unknown, more: object = { providerExecuted: true }) => [call(more), { type: "tool-result", toolCallId: "c", toolName: "t", ...more, output: { type: "call", serverLabel: "s", name: "look", arguments: "{}", output: REASON, error } }];
  const sent = (parts: readonly object[], options: VercelNormalizerOptions = {}, outcome = "ok") => {
    const done = run(parts, options).of("tool.done")!;
    expect(done["outcome"]).toBe(outcome);
    expect(done["isError"]).toBe(outcome === "ok" ? undefined : true);
    return valueOf(done) as { output: string; error: unknown };
  };

  it("a call on a provider's tool server: the words of the failure are replaced, and what the server said beside them, and the call counts as failed", () => {
    const sentFailed = (parts: readonly object[], options: VercelNormalizerOptions = {}) => sent(parts, options, "error");
    expect(sentFailed(server(REASON))).toEqual({ type: "call", serverLabel: "s", name: "look", arguments: "{}", output: TOOL, error: TOOL });
    expect(sentFailed(server({ type: "http_error", code: 401, message: REASON, headers: { a: KEY } }))).toMatchObject({ output: TOOL, error: { type: "http_error", message: TOOL, code: "401" } });
    expect(sentFailed(server(REASON), WITH_REASONS)).toMatchObject({ output: CLEANED, error: CLEANED });
    expect(sentFailed(server({ type: REASON, message: REASON }), WITH_REASONS)).toMatchObject({ error: { message: CLEANED } });
    for (const other of [[REASON], 7, true]) expect(sentFailed(server(other))).toMatchObject({ output: TOOL, error: TOOL });
    expect(JSON.stringify(sentFailed(server({ type: "x", message: REASON, headers: { a: KEY } })).error)).toBe(JSON.stringify({ type: "x", message: TOOL }));
    // What the end says of it, by default and on request. An empty text is a failure, too.
    const end = (error: unknown, options: VercelNormalizerOptions = {}) => run(server(error), options).of("tool.done")!;
    expect(end(REASON)).toMatchObject({ errorText: TOOL });
    expect(end({ type: "http_error", code: 401, message: REASON })).toMatchObject({ errorText: TOOL, errorCode: "401" });
    expect(end(REASON, WITH_REASONS)).toMatchObject({ errorText: CLEANED });
    for (const none of ["", {}, 7, true, false, [REASON]]) for (const options of [{}, WITH_REASONS]) expect(end(none, options)).toMatchObject({ outcome: "error", errorText: TOOL });
    expect(valueOf(end(""))).toMatchObject({ output: TOOL });
    for (const none of [null, undefined]) expect(end(none)).not.toHaveProperty("errorText");
  });

  it("a part of an MCP result that no block can hold follows the rule for what can't be read", () => {
    const m = { toolMetadata: { clientName: "m" } };
    const done = run([call(m), { type: "tool-result", toolCallId: "c", toolName: "t", ...m, output: { content: [{ type: "chart", error: { message: REASON }, password: "x", note: REASON }, { type: "text", text: REASON }] } }]).of("tool.done")!;
    expect(done).toMatchObject({ outcome: "ok", content: [{ type: "provider-raw", raw: { type: "chart", error: { message: REQUEST }, note: CLEANED } }, { type: "text", text: REASON }] });
    expect(JSON.stringify(done)).not.toContain("password");
  });

  it("no failure, or a result of the app's own tool: nothing is touched", () => {
    expect(sent(server(null))).toMatchObject({ output: REASON, error: null });
    expect(sent(server(REASON, {}))).toMatchObject({ output: REASON, error: REASON });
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
  const frame = (part: object, options: VercelNormalizerOptions = {}) => native(run([part], { ...options, ...WHOLE }));
  const native = (out: ReturnType<typeof run>) => (out.of("ext.vercel.unparsed")?.["native"] ?? out.of("ext.vercel.frame")?.["frame"]) as { [k: string]: unknown };

  it("an error under any name that says so, at any depth; the part's other texts lose known keys", () => {
    for (const options of [{}, WITH_REASONS]) {
      const out = frame({ type: "new-kind", lastError: held, errors: [failure({ headers: { a: HEX } }), held, REASON], errorText: REASON, deep: [{ step: { final_error: held } }], note: REASON, isError: true, errorCount: 2, error_code: "e_1" }, options);
      for (const secret of [KEY, HEX]) expect(JSON.stringify(out)).not.toContain(secret);
      expect(out).toMatchObject({ note: CLEANED, isError: true, errorCount: 2, error_code: "e_1", lastError: { code: "E_CODE" }, deep: [{ step: { final_error: { code: "E_CODE" } } }] });
      if (options === WITH_REASONS) expect(out).toMatchObject({ errorText: CLEANED, errors: [{ message: CLEANED }, { message: CLEANED }, CLEANED] });
      else expect(JSON.stringify([out["errorText"], out["errors"], out["lastError"], out["deep"]])).not.toContain("provider said");
    }
  });

  it("a known part that is not complete: its error is reduced, and what looks like one in the tool's input is left out", () => {
    const out = frame({ type: "tool-error", toolName: "t", input: { error: REASON }, error: held });
    // Under such a name core sees an error: with `carryOriginal` it is left out, and `partial` says so.
    expect(out["input"]).toEqual({});
    for (const secret of [KEY, HEX]) expect(JSON.stringify(out["error"])).not.toContain(secret);
  });

  it("without an error, only known keys and credentials by name go", () => {
    expect(frame({ type: "new-kind", note: REASON, headers: { a: "b", authorization: HEX }, isError: false, errors: null })).toEqual({ type: "new-kind", note: CLEANED, headers: { a: "b" }, isError: false, errors: null });
  });

  it("what is no part: a text alone, and a list", () => {
    const whole = (v: unknown) => run([v as object], WHOLE).of("ext.vercel.unparsed")!["native"];
    expect(whole(REASON)).toBe(CLEANED);
    expect(whole([REASON, { password: HEX, keep: 1 }])).toEqual([CLEANED, { keep: 1 }]);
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
    const out = run([part as object], WHOLE);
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
    expect(JSON.stringify(valueOf(own.of("tool.done")!))).toBe(JSON.stringify({ history: bare }));
  });

  it("near misses in a tool's data stay: a signature of anything else, an approval of the app's own, a credit token", () => {
    const data = { signature: SIGNED, contract: { type: "contract", signature: SIGNED, approval: { id: "7", signature: SIGNED } }, order: { approval: { id: "8", signature: SIGNED } }, step: { type: "tool-kit", approval: { signature: SIGNED } }, thought: { type: "reasoning", signature: SIGNED }, fallbackCreditToken: TOKEN, 2: "b", 1: "a" };
    const out = run([call({ input: data }), { type: "tool-result", toolCallId: "c", toolName: "t", output: data }]);
    expect(JSON.stringify(out.of("tool.args.assembled")!["input"])).toBe(JSON.stringify(data));
    expect(JSON.stringify(valueOf(out.of("tool.done")!))).toBe(JSON.stringify(data));
  });

  it("another signature with the same name stays", () => {
    const out = run([{ type: "new-kind", signature: SIGNED, part: { type: "reasoning", signature: SIGNED } }], WHOLE);
    expect(out.of("ext.vercel.unparsed")).toMatchObject({ native: { signature: SIGNED, part: { signature: SIGNED } } });
  });

  it("the provider's credit and resumption tokens, in the metadata of every kind of part", () => {
    const providerMetadata = { anthropic: { fallbackCreditToken: TOKEN, stopDetails: { fallback_credit_token: TOKEN, resumption: { token: TOKEN } }, requestId: "K" }, p: { fallbackCreditToken: TOKEN, itemId: "K" } };
    const kinds: object[] = [
      ...["text", "reasoning"].flatMap((k) => [{ type: `${k}-start`, id: k, providerMetadata }, { type: `${k}-delta`, id: k, text: "", providerMetadata }, { type: `${k}-delta`, id: k, text: "a", providerMetadata }, { type: `${k}-end`, id: k, providerMetadata, citations: [{ source: { type: "source", sourceType: "document", id: "d", providerMetadata } }] }]),
      { type: "tool-input-start", id: "c", toolName: "t", providerMetadata }, { type: "tool-input-end", id: "c", providerMetadata }, call({ providerMetadata }), { type: "tool-result", toolCallId: "c", toolName: "t", output: "x", providerMetadata }, { type: "tool-error", toolCallId: "d", toolName: "t", error: "x", providerMetadata },
      { type: "source", sourceType: "url", id: "s", url: "https://x.example", providerMetadata }, { type: "file", file: { base64: "", mediaType: "a/b" }, providerMetadata }, { type: "reasoning-file", file: { base64: "", mediaType: "a/b" }, providerMetadata }, { type: "custom", kind: "p.k", providerMetadata }, { type: "new-kind", providerMetadata },
      { type: "finish-step", finishReason: "stop", usage: {}, response: { id: "r" }, providerMetadata },
    ];
    for (const options of [{}, WHOLE]) {
      const out = run(kinds, options);
      expect(out.all).not.toContain(TOKEN);
      expect(out.of("text.start")).toMatchObject({ providerMetadata: { anthropic: { requestId: "K" }, p: { itemId: "K" } } });
    }
  });
});

describe("the code of an error", () => {
  const codes = (code: unknown, options: VercelNormalizerOptions) => {
    const [failed, tool] = [run([{ type: "error", error: failure({ code, isRetryable: true }) }], options), run(thrown(failure({ code })), options)];
    expect(failed.of("turn.error")).toMatchObject({ retriable: true });
    return [failed.of("error")!["code"], failed.of("turn.error")!["code"], tool.of("tool.done")!["errorCode"]];
  };

  it.each([["rate_limit_exceeded", "rate_limit_exceeded"], ["ECONNREFUSED", "ECONNREFUSED"], [429, "429"], ["a.b:c-d", "a.b:c-d"]])("%s goes out", (code, sent) => {
    for (const options of [{}, WITH_REASONS]) expect(codes(code, options)).toEqual([sent, sent, sent]);
  });

  it.each([["a sentence", "not a code"], ["an empty text", ""], ["a long word", "x".repeat(65)], ["a key", KEY], ["an object", {}], ["nothing", undefined], ["no number", NaN]])("%s does not", (_name, code) => {
    for (const options of [{}, WITH_REASONS]) expect(codes(code, options)).toEqual([undefined, undefined, undefined]);
  });
});

describe("the code of a failure that the app reports", () => {
  it("goes out like any other, beside the app's own text or the fixed one", () => {
    for (const options of [{}, WITH_REASONS]) {
      const own = run([{ type: VERCEL_HOST_ERROR, message: "Please try again.", code: "E_OWN" }], options);
      for (const type of ["error", "turn.error"]) expect(own.of(type)).toMatchObject({ message: "Please try again.", code: "E_OWN" });
      expect(run([{ type: VERCEL_HOST_ERROR, message: "x", code: "not a code" }], options).of("turn.error")).not.toHaveProperty("code");
    }
    expect(run([failure({ type: VERCEL_HOST_ERROR, code: "ECONNRESET" })]).of("turn.error")).toMatchObject({ message: REQUEST, code: "ECONNRESET" });
  });
});

describe("the option carryErrorText", () => {
  it.each([["a string", "true"], ["a number", 1], ["zero", 0], ["null", null], ["an object", {}]])("%s is refused when the normalizer is created", (_name, value) => {
    expect(() => createVercelNormalizer({ carryErrorText: value } as unknown as VercelNormalizerOptions)).toThrow(/^The option carryErrorText accepts: true or false$/);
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
    for (const parts of [[{ type: "error", error: new Error(said) }], thrown(new Error(said)), [{ type: "raw", rawValue: { error: { message: said } } }]]) expect(run(parts, WITH_REASONS).all).not.toContain(WORD);
  });
});

describe("the parts of one MCP result share the limit for long texts", () => {
  const KEY = `sk-proj-${"a1B2".repeat(12)}`;
  const long = (length: number): string => `data:text/plain,${"word ".repeat(length / 5)}${KEY}`;
  const output = (data: string, isError = false, length = 60) => ({ content: Array.from({ length }, () => ({ type: "new", data })), ...(isError ? { isError } : {}) });
  const shown = (n: ReturnType<typeof createVercelNormalizer>, given: unknown, toolCallId = "c"): string[] => {
    const done = n.push({ type: "tool-result", toolCallId, toolName: "t", input: {}, output: given, toolMetadata: { clientName: "m" } } as never).find((e) => e.type === "tool.done");
    return (done as unknown as { content: { raw: { data: string } }[] }).content.map(({ raw }) => raw.data);
  };
  const cleaned = long(300_000).replace(KEY, "[removed]");

  it.each([false, true])("60 long parts, failed %s: as many are read as one event allows, the others are left out", (isError) => {
    const texts = shown(createVercelNormalizer(), output(long(300_000), isError));
    // The first ones are there whole, so the result is read only once.
    expect(texts.map((t) => (t === cleaned ? "read" : t))).toEqual([...Array<string>(3).fill("read"), ...Array<string>(57).fill("[removed]")]);
  });

  it("20 parts of 900,000 characters: one is read", () => {
    const texts = shown(createVercelNormalizer(), output(long(900_000), false, 20));
    expect(texts.map((t) => (t === long(900_000).replace(KEY, "[removed]") ? "read" : t))).toEqual(["read", ...Array<string>(19).fill("[removed]")]);
  });

  it("the next result has a limit of its own, and 60 ordinary parts all stay", () => {
    const n = createVercelNormalizer();
    expect(shown(n, output(long(300_000)))[0]).toBe(cleaned);
    expect(shown(n, output(long(300_000)), "d")[0]).toBe(cleaned);
    expect(new Set(shown(n, output(long(1_000)), "e"))).toEqual(new Set([long(1_000).replace(KEY, "[removed]")]));
  });
});

describe("known forms of keys in what a provider writes beside the answer", () => {
  const FORMS = ["sk-proj-Fake0Fake1Fake2Fake3Fake4Fake5", "sk-ant-api03-Fake0Fake1Fake2Fake3Fake4Fake5", "AIzaSyFake0Fake1Fake2Fake3Fake4Fake567890"];
  const go = (parts: readonly object[]) => run(parts).all;
  const refusal = (stopDetails: object) => [{ type: "text-start", id: "0" }, { type: "text-end", id: "0" }, { type: "finish-step", finishReason: "content-filter", rawFinishReason: "refusal", usage: {}, response: { id: "r", modelId: "m" }, providerMetadata: { anthropic: { stopDetails } } }];
  const details = (parts: readonly object[]) => (run(parts).of("message.metadata") as unknown as { metadata: { stopDetails: object } }).metadata.stopDetails;

  it.each(FORMS)("the details of a refusal: %s goes, and nothing else", (key) => {
    const said = { type: "refusal", category: "bio", explanation: `It quotes ${key} here.`, recommendedModel: "m" };
    const more = { ...said, token: "a word", deep: [{ password: "p", more: key }] }; // what this version doesn't know goes out by its name
    expect(go(refusal(more))).not.toContain(key);
    expect(details(refusal(more))).toEqual({ ...said, explanation: "It quotes [removed] here." });
  });

  it("a key or a signed token of any length goes, alone in its member too", () => {
    const token = (length: number): string => `eyJhbGciOiJIUzI1NiJ9.${"eyJGYWtlIjoiMSJ9Ab".repeat(length / 18)}.${"Zm9vYmFy0Ab-_".repeat(4)}`;
    for (const length of [150, 324, 400, 900, 5_000, 20_000]) {
      for (const key of [token(length), `sk-${"Fake0Fake1".repeat(length / 10)}`, `sk-proj-${"Fa-ke_0Fake1".repeat(length / 12)}`]) {
        for (const text of [key, `see ${key}`]) expect(JSON.stringify(details(refusal({ type: "refusal", explanation: text, list: [text] }))), `${length} ${key.slice(0, 9)}`).not.toMatch(/Fake|eyJ|Zm9v/);
      }
    }
  });

  it("without a key they come out byte for byte", () => {
    const said = { type: "refusal", explanation: "The request asks for it, see https://a.example/policy?x=1#sk.", category: null, recommendedModel: "claude-opus-5-5" };
    expect(JSON.stringify(details(refusal(said)))).toBe(JSON.stringify(said));
  });

  const PLACES: [string, (metadata: object) => object[]][] = [
    ["a text's start", (providerMetadata) => [{ type: "text-start", id: "0", providerMetadata }]],
    ["a text's end", (providerMetadata) => [{ type: "text-start", id: "0" }, { type: "text-end", id: "0", providerMetadata }]],
    ["an empty piece of a text", (providerMetadata) => [{ type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: "", providerMetadata }]],
    ["who made a call", (providerMetadata) => [call({ providerMetadata: { p: { caller: { type: "program", ...providerMetadata } } } })]],
    ["a source", (providerMetadata) => [{ type: "source", sourceType: "url", id: "s", url: "https://a.example", providerMetadata }]],
    ["a file", (providerMetadata) => [{ type: "file", file: { base64: "aGk=", mediaType: "image/png" }, providerMetadata }]],
    ["a file of the thinking", (providerMetadata) => [{ type: "reasoning-file", file: { base64: "aGk=", mediaType: "image/png" }, providerMetadata }]],
    ["an approval that a policy asked for", (providerMetadata) => [{ type: "tool-approval-request", approvalId: "a", isAutomatic: true, toolCall: call({ providerMetadata }) }]],
    ["an approval that a policy gave", (providerMetadata) => [{ type: "tool-approval-response", approvalId: "a", approved: true, toolCall: call({ providerMetadata }) }]],
    ["a citation that has no place on a text", (providerMetadata) => [{ type: "text-start", id: "0" }, { type: "text-end", id: "0", citations: [{ source: { type: "source", sourceType: "other", id: "d", providerMetadata } }] }]],
  ];
  /** The metadata, wherever it stands in the events. */
  const found = (parts: object[], options: VercelNormalizerOptions = {}): string => {
    const out: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v !== "object" || v === null) return;
      for (const [k, x] of Object.entries(v)) (k === "providerMetadata" ? out.push(JSON.stringify(x)) : walk(x));
    };
    const n = createVercelNormalizer(options);
    walk([{ type: "start" }, { type: "start-step", warnings: [] }, ...parts].flatMap((p) => n.push(p)));
    return [...new Set(out)].join();
  };

  it.each(PLACES)("%s: known forms go from the metadata, at any depth and under any name", (_, at) => {
    for (const key of FORMS) {
      const said = found(at({ p: { note: `see ${key}`, url: `https://api.example/x?key=${key}`, deep: [{ sign: key, token: "a word" }] } }), { carryOriginal: true });
      expect(said).not.toContain(key);
      expect(said).toContain('"note":"see [removed]"');
      expect(said).toContain('"token":"a word"'); // no member goes by its name
    }
  });

  it.each(PLACES)("%s: what a provider needs back stays byte for byte", (place, at) => {
    // Letters that look like the beginning of a key are in them on purpose.
    const [seal, short] = [`gAAAAAB${"x7Yq-sk-Fake0Fake1Fake2Fake3Zk_".repeat(40)}`, "Ev/sk-ant-aB3+Zz9=="];
    // Under names of no known provider; the test below has the known ones.
    const metadata = {
      p1: { itemId: "msg_0a1b2c", phase: "final_answer", reasoningEncryptedContent: seal},
      p2: { signature: seal, redactedData: short, caller: { type: "code_execution_20260120", toolId: "srvtoolu_1" }, citations: [{ type: "char_location", cited_text: `the document says ${FORMS[1]}`, document_title: "D", encrypted_index: seal }] },
      p3: { thoughtSignature: seal, serverToolCallId: "s" },
      record: { signature: JSON.stringify({ id: "rs_1", token: "t", link: `https://a.example/?key=${FORMS[2]}`, text: `a b ${FORMS[0]}` }) },
      p4: { reasoning_details: [{ type: "reasoning.encrypted", data: seal }, { type: "reasoning.text", signature: seal }] },
    };
    expect(found(at(metadata))).toBe(JSON.stringify(place === "who made a call" ? { p: { caller: { type: "program", ...metadata } } } : metadata));
  });

  it.each(PLACES)("%s: under the name of a sealed value only one text stays, not a list or an object", (place, at) => {
    const said = found(at({ p: { signature: { note: FORMS[0] }, encrypted_content: [FORMS[1]], redactedData: FORMS[2] } }), { carryOriginal: true });
    const kept = { p: { signature: { note: "[removed]" }, encrypted_content: ["[removed]"], redactedData: FORMS[2] } };
    expect(said).toBe(JSON.stringify(place === "who made a call" ? { p: { caller: { type: "program", ...kept } } } : kept));
  });

  it("what Google says of an answer's sources; the search words and the piece of the answer are content", () => {
    const [key] = FORMS as [string];
    const google = (more?: string) => ({ webSearchQueries: [key], groundingSupports: [{ segment: { text: key, ...(more !== undefined ? { more } : {}) }, groundingChunkIndices: [0], ...(more !== undefined ? { more } : {}) }] });
    const sent = run([{ type: "text-start", id: "0" }, { type: "text-end", id: "0" }, { type: "finish-step", finishReason: "stop", usage: {}, response: { id: "r" }, providerMetadata: { google: { groundingMetadata: google(`x ${key}`) } } }]).of("message.metadata") as unknown as { metadata: { groundingMetadata: object } };
    expect(sent.metadata.groundingMetadata).toEqual(google());
  });

  it.each(PLACES.filter(([place]) => place !== "who made a call"))("%s: of a known provider, too, what it needs back stays byte for byte", (_, at) => {
    const seal = `gAAAAAB${"x7Yq-sk-Fake0Fake1Fake2Fake3Zk_".repeat(40)}`;
    const metadata = { openai: { itemId: "msg_1", encryptedContent: seal }, anthropic: { signature: seal, encryptedIndex: seal, citations: [{ type: "web_search_result_location", cited_text: `it says ${FORMS[1]}`, encrypted_index: seal }] }, google: { thoughtSignature: seal }, openrouter: { reasoning_details: [{ type: "reasoning.encrypted", data: seal }] } };
    expect(found(at(metadata))).toBe(JSON.stringify(metadata));
  });

  it.each(PLACES)("%s: a member that its name says to be a credential loses its value also inside what goes back whole", (_, at) => {
    const secrets = { client_secret: "hunter2", list: [{ access_token: "abc" }], password: "p", token: "aB3dEf6hIj9kLmN0aB3dEf6hIj9k" };
    const words = { token: "a word", error: "x", signature: "S", data: "D", type: "t", id: "i", text: "a thought", format: "f", index: 0, password_set: true };
    const gone = { client_secret: "[removed]", list: [{ access_token: "[removed]" }], password: "[removed]", token: "[removed]" };
    for (const name of ["caller", "citations", "reasoning_details", "from", "to"]) {
      const bag = (more: object) => ({ p: { [name]: [{ ...words, ...more }] } });
      expect(found(at(bag(secrets)))).toContain(JSON.stringify([{ ...words, ...gone }]));
      expect(found(at(bag({})))).toContain(JSON.stringify([words]));
    }
  });

  it("an object where a known provider has a text today goes out by its name; a cost of an unknown one leaves without a word; with the original the first stays, without the key, and a cost needs its own option", () => {
    const [key] = FORMS as [string];
    const parts = (n: number) => [{ type: "text-start", id: String(n), providerMetadata: { openai: { phase: { note: `n${n} ${key}` } }, acme: { cost: n, reasoning_details: [{ totalCost: n + 10 }], id: "a", signature: "s" } } }];
    const n = createVercelNormalizer(), full = createVercelNormalizer({ carryOriginal: true });
    const sent = (z: ReturnType<typeof createVercelNormalizer>) => [{ type: "start" }, { type: "start-step", warnings: [] }, ...parts(1), ...parts(2)].flatMap((p) => z.push(p)) as unknown as { type: string; name?: string; providerMetadata?: object }[];
    const names = (events: ReturnType<typeof sent>) => events.filter((e) => e.type === "ext.vercel.unparsed").map((e) => (e as unknown as { name: string }).name).sort();
    const [short, long] = [sent(n), sent(full)];
    expect([names(short), names(long)]).toEqual(Array(2).fill(["acme.id", "openai.phase"]));
    const bags = (events: ReturnType<typeof sent>) => events.filter((e) => e.type === "text.start").map((e) => e.providerMetadata);
    expect(bags(short)).toEqual([1, 2].map((i) => ({ openai: {}, acme: { reasoning_details: [{ totalCost: i + 10 }], signature: "s" } })));
    expect(bags(long)).toEqual([1, 2].map((i) => ({ openai: { phase: { note: `n${i} [removed]` } }, acme: { reasoning_details: [{ totalCost: i + 10 }], id: "a", signature: "s" } })));
    expect(bags(sent(createVercelNormalizer({ carryCost: true })))).toEqual([1, 2].map((i) => ({ openai: {}, acme: { cost: i, reasoning_details: [{ totalCost: i + 10 }], signature: "s" } })));
  });

  it("a member that the package doesn't know, beside what it knows", () => {
    const [key] = FORMS as [string];
    for (const part of [{ type: "file", file: { base64: "aGk=", mediaType: "image/png", more: key } }, { type: "reasoning-file", file: { base64: "aGk=", mediaType: "image/png" }, more: { a: [key] } }, { type: "steering-message", id: "m", message: { role: "user", content: "x" }, more: key }, { type: "tool-approval-request", approvalId: "a", isAutomatic: true, toolCall: call({ more: key }), more: key }]) {
      const { all } = run([part]);
      expect(all, part.type).not.toContain(key);
      const full = createVercelNormalizer({ carryOriginal: true });
      const whole = JSON.stringify([{ type: "start" }, { type: "start-step", warnings: [] }, part].flatMap((p) => full.push(p)));
      expect(whole, part.type).not.toContain(key);
      if (part.type !== "file") expect(whole, part.type).toContain("[removed]"); // a file has an event of its own, without such a member
    }
  });

  describe("a tool that the provider runs, whose failure comes as a result", () => {
    const [KEY] = FORMS as [string];
    const FIXED = "The tool call failed. Details are not shown.";
    /** What the SDK gives when the provider's package doesn't mark the failure. */
    const result = (output: unknown, more: object = { providerExecuted: true }, options = {}) => {
      const { all, of } = run([call({ ...more }), { type: "tool-result", toolCallId: "c", toolName: "t", input: {}, ...more, output }], options);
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

    it.each(FAILURES)("%s: clients get the fixed text; with the option the words, less keys and named credentials", (_, output) => {
      const [plain, full] = [result(output), result(output, undefined, { carryErrorText: true })];
      for (const { all } of [plain, full]) for (const secret of [KEY, "hunter2"]) expect(all).not.toContain(secret);
      expect(plain.all).not.toContain("no access");
      expect(plain.all).toContain(FIXED);
      expect(full.all).toContain("no access with [removed]");
      expect([plain.done["outcome"], full.done["outcome"]]).toEqual(["ok", "ok"]);
      expect(Object.keys(valueOf(plain.done) as object)).toEqual(Object.keys(valueOf(full.done) as object));
    });

    it.each(FAILURES)("%s: what the provider signed or sealed in it stays byte for byte", (_, output) => {
      for (const seal of SEALS) {
        const sealed = { signature: seal, thoughtSignature: seal, encrypted_content: seal, thought_signature: seal, encrypted_index: seal, encryptedStdout: seal, nested: [{ encryptedContent: seal, note: KEY }] };
        const with_ = Array.isArray(output) ? output.map((one: { error?: object }) => (one.error === undefined ? one : { ...one, error: { ...one.error, ...sealed } })) : "error" in output && typeof (output as { error: unknown }).error === "object" ? { ...output, error: { ...(output as { error: object }).error, ...sealed } } : "error" in output ? { ...output, error: { ...sealed, message: words.message } } : { ...output, ...sealed };
        for (const options of [{}, { carryErrorText: true }]) {
          const { done, all } = result(with_, undefined, options);
          const at = valueOf(done) as { [k: string]: unknown } & { error?: object }[];
          const got = (Array.isArray(at) ? at[1]!.error : ("error" in at ? at["error"] : at)) as { [k: string]: unknown };
          expect(got).toMatchObject({ signature: seal, thoughtSignature: seal, encrypted_content: seal, thought_signature: seal, encrypted_index: seal, encryptedStdout: seal, nested: [{ encryptedContent: seal }] });
          expect(all).not.toContain("hunter2");
          expect((got["nested"] as { note: string }[])[0]!.note).not.toContain(KEY);
        }
      }
    });

    it("a hosted server's failure keeps its sealed values, too", () => {
      for (const seal of SEALS) expect(valueOf(result({ type: "call", serverLabel: "s", name: "look", arguments: "{}", output: { signature: seal, text: KEY }, error: { message: words.message, signature: seal } }).done)).toMatchObject({ output: { signature: seal, text: FIXED }, error: { signature: seal } });
    });

    it("keeps its kind and its code, and a failure that has no words stays as it is", () => {
      expect(valueOf(result(FAILURES[2]![1]).done)).toMatchObject({ type: "web_search_tool_result_error", errorCode: "unavailable", message: FIXED });
      const bash = { type: "bash_code_execution_tool_result_error", error_code: "unavailable" };
      expect(valueOf(result(bash).done)).toEqual(bash);
    });

    it.each([
      ["Anthropic", { type: "bash_code_execution_result", stdout: `out KEY`, stderr: `err KEY`, return_code: 1, content: [] }, { return_code: 0 }],
      ["OpenAI, an exit code", { output: [{ stdout: "out KEY", stderr: "", outcome: { type: "exit", exitCode: 2 } }] }, { output: [{ stdout: "out KEY", stderr: "", outcome: { type: "exit", exitCode: 0 } }] }],
      ["OpenAI, out of time", { output: [{ stdout: "", stderr: "err KEY", outcome: { type: "timeout" } }] }, { output: [{ stdout: "", stderr: "err KEY", outcome: { type: "exit", exitCode: 0 } }] }],
      ["Google", { outcome: "OUTCOME_FAILED", output: "err KEY" }, { outcome: "OUTCOME_OK" }],
      ["Google, out of time", { outcome: "OUTCOME_DEADLINE_EXCEEDED", output: "err KEY" }, { outcome: "OUTCOME_OK" }],
    ] as [string, object, object][])("a program that failed (%s): what it printed stays, less keys; one that ran well is not touched", (_, failed, well) => {
      const [bad, good] = [failed, { ...failed, ...well }].map((o) => JSON.parse(JSON.stringify(o).replaceAll("KEY", KEY)) as object) as [object, object];
      expect(JSON.stringify(valueOf(result(bad).done))).toBe(JSON.stringify(failed).replaceAll("KEY", "[removed]"));
      expect(valueOf(result(good).done)).toEqual(good);
    });

    /** A key alone, one filled up like base64, and words: under the name of a sealed value they are none. */
    const PLAIN = [KEY, `${KEY}==`, `the key is ${KEY}`];
    const NAMES = ["signature", "thoughtSignature", "thought_signature", "encrypted_content", "encryptedContent", "encrypted_stdout", "encryptedIndex", "encrypted_new"];
    it.each(NAMES)("`%s` keeps no secret whole that is not sealed, wherever it stands in a failure", (name) => {
      for (const plain of PLAIN) {
        const held = { [name]: plain, nested: [{ [name]: plain }] };
        for (const output of [{ isError: true, ...held }, { type: "x_error", ...held }, { error: { message: "no", ...held } }, [{ error: held }], { stdout: "a", return_code: 1, ...held }, { output: [{ stdout: "a", outcome: { type: "timeout" }, ...held }] }, { type: "call", serverLabel: "s", name: "look", output: held, error: { message: "no", ...held } }])
          expect(JSON.stringify([result(output).all, result(output, undefined, { carryErrorText: true }).all]), JSON.stringify(output)).not.toContain(KEY);
      }
    });

    it("a password that somebody encrypted is one all the same", () => {
      const secret = "QUJDREVGR0hJSktMTU5PUA==";
      expect(result({ isError: true, encrypted_password: secret, error: { message: "no", encryptedApiKey: secret } }).all).not.toContain(secret);
    });

    it("sealed output of a failed program goes back unchanged, and so does what is sealed in its error", () => {
      const sealed = { signature: SEALS[0], encrypted_stdout: SEALS[0], encryptedIndex: SEALS[1] };
      const output = { type: "encrypted_code_execution_result", ...sealed, stderr: "", return_code: 1, content: [sealed] };
      expect(valueOf(result(output).done)).toEqual(output);
      expect(valueOf(result({ ...output, error: { message: KEY, ...sealed } }).done)).toMatchObject({ ...sealed, content: [sealed], error: sealed });
    });

    it("the arguments that a failed call ran with stay as they were, and only they", () => {
      const input = { note: KEY };
      const done = run([{ type: "tool-error", toolCallId: "c", toolName: "t", input, error: new Error(`no: ${KEY}`) }], { carryErrorText: true }).of("tool.done")! as { [k: string]: unknown };
      expect(done["executedInput"]).toEqual(input);
      expect(JSON.stringify({ ...done, executedInput: undefined })).not.toContain(KEY);
    });

    it("a result without such a mark stays byte for byte, a failure that nothing marks among them", () => {
      for (const output of [{ action: { type: "search", query: KEY }, sources: [{ type: "url", url: `https://a.example/${KEY}` }] }, { error: null, a: KEY }, { error: "", isError: false }, { type: "code_execution_result", stdout: KEY, stderr: "", return_code: 0 }, [{ url: "https://a.example", status: "error" }], `failed: ${KEY}`, null, 7])
        if (typeof output === "string") expect(result(output).done).toMatchObject({ content: [{ type: "text", text: output }] }); // a text stands only there
        else expect(JSON.stringify(valueOf(result(output).done))).toBe(JSON.stringify(output));
    });

    it("the app's own tool is not touched", () => {
      for (const [, output] of FAILURES) expect(valueOf(result(output, {}).done)).toEqual(output);
    });

    it("the same failure that the SDK knows for one closes as an error", () => {
      const { all, of } = run([call({ providerExecuted: true }), { type: "tool-error", toolCallId: "c", toolName: "t", input: {}, providerExecuted: true, error: words }]);
      expect(of("tool.done")).toMatchObject({ outcome: "error", errorText: FIXED });
      expect(all).not.toContain("hunter2");
    });
  });

  it("what the app, the model and a page wrote stays in such a frame", () => {
    const [key] = FORMS as [string];
    const parts = [{ type: "steering-message", id: "m", message: { role: "user", content: key } }, { type: "tool-approval-response", approvalId: "a", approved: false, reason: `because ${key}`, toolCall: call({ input: { a: key }, title: key }) }];
    expect(run([{ type: "source", sourceType: "url", id: "s", url: `https://a.example/${key}`, title: key }]).of("source")!["source"]).toMatchObject({ url: "https://a.example/[removed]", title: key }); // an address is no content
    for (const part of parts) expect(JSON.stringify(run([part]).of("ext.vercel.frame")!["frame"]), part.type).toBe(JSON.stringify("reason" in part ? { ...part, reason: "because [removed]" } : part)); // the reason of a no reads as an error text does
  });

  it("one event reads only so much of long texts in all its metadata", () => {
    const long = `data:text/plain,${"word ".repeat(60_000)}${FORMS[0]}`;
    const said = JSON.parse(found([{ type: "text-start", id: "0", providerMetadata: { p: { list: Array.from({ length: 60 }, () => long) } } }], { carryOriginal: true })) as { p: { list: string[] } };
    expect(said.p.list.map((x) => (x === long.replace(FORMS[0]!, "[removed]") ? "read" : x))).toEqual([...Array<string>(3).fill("read"), ...Array<string>(57).fill("[removed]")]);
  });
});
