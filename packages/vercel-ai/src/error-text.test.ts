/**
 * The reason this facet gives for an error when the app asks for reasons: an Error's own message, except where the
 * AI SDK error has a structure the text can be built from, and a named member,
 * never the whole value, of a thrown value that is not an Error.
 */
import { DownloadError } from "ai";
import { describe, expect, it } from "vitest";
import type { AgEvent } from "@silverprotocol/core";
import { createVercelNormalizer } from "./index.js";

const MARK = "PLANTED-VALUE";
/** The symbol the AI SDK's own class test reads. */
const MARKER = Symbol.for("vercel.ai.error.AI_DownloadError");
const URL_TEXT = `https://files.example/a.pdf?q=${MARK}`;

/** The AI SDK's download error (@ai-sdk/provider-utils), by its own members. */
function downloadError(o: { statusCode?: number; statusText?: string; cause?: unknown; message?: string; url?: string }): Error {
  const url = o.url ?? URL_TEXT;
  const message = o.message ?? (o.cause === undefined ? `Failed to download ${url}: ${o.statusCode} ${o.statusText}` : `Failed to download ${url}: ${String(o.cause)}`);
  return Object.assign(new Error(message, { cause: o.cause }), { name: "AI_DownloadError", [MARKER]: true, url, statusCode: o.statusCode, statusText: o.statusText });
}
const run = (parts: unknown[]): AgEvent[] => {
  const n = createVercelNormalizer({ invokeId: "t", carryErrorText: true });
  return [...[{ type: "start" }, ...parts].flatMap((p) => n.push(p)), ...n.flush()];
};
/** The text on every error-bearing event of a run that meets `error` as a stream error. */
const streamTexts = (error: unknown) => run([{ type: "error", error }]).flatMap((e) => (e.type === "error" || e.type === "turn.error" ? [e.message] : []));
const toolDone = (error: unknown) => run([{ type: "tool-call", toolCallId: "t1", toolName: "x", input: {} }, { type: "tool-error", toolCallId: "t1", toolName: "x", input: {}, error }]).find((e) => e.type === "tool.done");
const invalidCall = (error: unknown) => run([{ type: "tool-call", toolCallId: "t1", toolName: "x", input: {}, invalid: true, error }]).filter((e) => e.type.startsWith("ext."));
const both = (t: string) => [t, t];

describe("error text: the AI SDK's download error is built from its status", () => {
  it("an HTTP status is named; without one the text is fixed", () => {
    expect(streamTexts(downloadError({ statusCode: 403, statusText: "Forbidden" }))).toEqual(both("Failed to download a file: HTTP 403"));
    expect(streamTexts(downloadError({ statusCode: 503, statusText: MARK }))).toEqual(both("Failed to download a file: HTTP 503"));
    expect(streamTexts(downloadError({ cause: new TypeError("fetch failed") }))).toEqual(both("Failed to download a file"));
    expect(streamTexts(downloadError({ message: `Download of ${URL_TEXT} exceeded maximum size` }))).toEqual(both("Failed to download a file"));
    expect(streamTexts({ name: "AI_DownloadError", url: URL_TEXT, statusCode: 404, message: `Failed to download ${URL_TEXT}: 404` })).toEqual(both("Failed to download a file: HTTP 404"));
  });

  it("an error that repeats a download error's text gets the same text: as its cause, a retry's last error, or one of its errors", () => {
    const inner = downloadError({ statusCode: 403, statusText: "Forbidden" });
    const wraps = [
      new Error(`Could not read the attachment: ${inner.message}`, { cause: inner }),
      Object.assign(new Error(`Failed after 3 attempts. Last error: ${inner.message}`), { name: "AI_RetryError", lastError: inner, errors: [inner] }),
      Object.assign(new Error(`All failed: ${inner.message}`), { errors: [new Error("first"), inner] }),
      new Error(`outer: ${inner.message}`, { cause: new Error(inner.message, { cause: inner }) }),
    ];
    for (const w of wraps) expect(streamTexts(w), w.message.slice(0, 20)).toEqual(both("Failed to download a file: HTTP 403"));
  });

  it("the SDK's marker alone identifies it, and so does its name alone; a like text alone does not", () => {
    const text = `Failed to download ${URL_TEXT}: 403 Forbidden`;
    const known = "Failed to download a file: HTTP 403";
    expect(streamTexts(Object.assign(new Error(text), { [MARKER]: true, statusCode: 403 }))).toEqual(both(known));
    expect(streamTexts(JSON.parse(JSON.stringify(downloadError({ statusCode: 403, statusText: "Forbidden" }))))).toEqual(both(known));
    expect(streamTexts(new Error("Failed to download the model list: 403 Forbidden"))).toEqual(both("Failed to download the model list: 403 Forbidden"));
  });

  it("two files give byte-identical events, on every route, whichever text and cause the error holds", () => {
    const other = `https://elsewhere.example/b?token=${MARK}-2`;
    const errors = (url: string): Error[] => {
      const next = `https://next.example/?token=${url.length}-${MARK}`; // not the error's own url
      const plain = [
        downloadError({ url, statusCode: 403, statusText: "Forbidden" }),
        downloadError({ url, cause: new TypeError(`fetch failed for ${url}`) }),
        downloadError({ url, message: `Redirect from ${next} to an unsafe address` }),
      ];
      return plain.flatMap((e) => [e, new Error(`wrapped: ${e.message}`, { cause: e }), Object.assign(new Error(`Last error: ${e.message}`), { name: "AI_RetryError", lastError: e })]);
    };
    const wire = (e: unknown) =>
      JSON.stringify([
        run([{ type: "error", error: e }]),
        run([{ type: "tool-call", toolCallId: "t1", toolName: "x", input: {} }, { type: "tool-error", toolCallId: "t1", toolName: "x", input: {}, error: e }]),
        run([{ type: "tool-call", toolCallId: "t1", toolName: "x", input: {}, invalid: true, error: e }]),
        run([{ type: "tool-error", error: e }]), // malformed: rides the frame carry
        run([{ type: "some-new-part", error: e }]),
        run([e]), // the error itself, pushed as if it were a part
      ]);
    const [a, b] = [errors(URL_TEXT), errors(other)];
    expect(a).toHaveLength(9);
    a.forEach((e, i) => {
      expect(wire(e), e.message.slice(0, 24)).toBe(wire(b[i]));
      for (const hidden of [MARK, "files.example", "elsewhere.example", "next.example"]) expect(wire(e)).not.toContain(hidden);
    });
  });

  it("an API call error gives its message; its url, request and response members are not read", () => {
    const e = Object.assign(new Error("Bad request"), { name: "AI_APICallError", url: URL_TEXT, requestBodyValues: { k: MARK }, responseHeaders: { k: MARK }, responseBody: MARK, statusCode: 400, isRetryable: false });
    expect(streamTexts(e)).toEqual(both("Bad request"));
    expect(JSON.stringify([run([{ type: "error", error: e }]), toolDone(e), invalidCall(e)])).not.toContain(MARK);
  });

  it("it is found at any depth and any place in a list, beside another one, and through a cycle", () => {
    const inner = downloadError({ statusCode: 403, statusText: "Forbidden" });
    let deep: Error = inner;
    for (let i = 0; i < 5000; i++) deep = new Error(`outer: ${inner.message}`, { cause: deep });
    const late = Object.assign(new Error(`All failed: ${inner.message}`), { errors: [...Array.from({ length: 300 }, (_, i) => new Error(`e${i}`)), inner] });
    const unrelated = downloadError({ url: "https://first.example/x", statusCode: 500, statusText: "x" });
    const [second, first] = [[unrelated, inner], [inner, unrelated]].map((errors) => Object.assign(new Error(`Last: ${inner.message}`), { errors }));
    const loop = Object.assign(new Error(`loop: ${inner.message}`), { errors: [] as unknown[] });
    loop.errors.push(loop, new Error("mid", { cause: loop }), inner);
    for (const e of [deep, late, second!, first!, loop]) {
      expect(streamTexts(e), e.message.slice(0, 10)).toEqual(both("Failed to download a file: HTTP 403"));
      expect(JSON.stringify([toolDone(e), invalidCall(e), run([{ type: "some-new-part", error: e }]), run([e])])).not.toContain(MARK);
    }
  });

  it("the installed SDK's own DownloadError is recognised, by its marker and by its name, live and as a JSON copy", () => {
    const live = new DownloadError({ url: URL_TEXT, statusCode: 403, statusText: "Forbidden" });
    expect(live.message).toContain(URL_TEXT);
    expect([live.name, Reflect.get(live, MARKER)]).toEqual(["AI_DownloadError", true]);
    const copy: unknown = JSON.parse(JSON.stringify(live));
    const nameless = new DownloadError({ url: URL_TEXT, statusCode: 403, statusText: "Forbidden" });
    nameless.name = "Error";
    for (const e of [live, copy, nameless]) expect(streamTexts(e)).toEqual(both("Failed to download a file: HTTP 403"));
    expect(streamTexts(new DownloadError({ url: URL_TEXT, cause: new Error("x") }))).toEqual(both("Failed to download a file"));
  });

  it("one held under an `error` member is found: in a plain object, an Error, a JSON copy, and below them", () => {
    const e = downloadError({ statusCode: 403, statusText: "Forbidden" });
    const known = "Failed to download a file: HTTP 403";
    const holders: unknown[] = [
      { error: e },
      { error: { message: e.message, error: e } },
      Object.assign(new Error(`failed: ${e.message}`), { error: e }),
      { message: `failed: ${e.message}`, cause: JSON.parse(JSON.stringify({ ...e, message: e.message })) },
      { name: "Wrapped", error: { cause: { name: "AI_DownloadError", url: URL_TEXT, statusCode: 403 }, message: `see ${URL_TEXT}` } },
    ];
    holders.forEach((h, i) => {
      expect(streamTexts(h), String(i)).toEqual(both(known));
      expect(toolDone(h), String(i)).toMatchObject({ errorText: known, content: [{ type: "text", text: known }] });
      expect(JSON.stringify([invalidCall(h), run([{ type: "some-new-part", error: h }]), run([{ type: "error", error: h }]), run([h])]), String(i)).not.toContain(MARK);
    });
  });

  it("a wrapper repeats a download error by its url alone or by its message alone, and the inner one may be known by name only", () => {
    const named = (o: object) => Object.assign(new Error("inner"), { name: "AI_DownloadError", statusCode: 403 }, o);
    const known = both("Failed to download a file: HTTP 403");
    expect(streamTexts(new Error(`could not open ${URL_TEXT}`, { cause: named({ url: URL_TEXT }) }))).toEqual(known);
    expect(streamTexts(new Error(`could not open: ${URL_TEXT} moved`, { cause: named({ message: `${URL_TEXT} moved` }) }))).toEqual(known);
    expect(streamTexts({ message: `could not open ${URL_TEXT}`, cause: { name: "AI_DownloadError", url: URL_TEXT, statusCode: 403 } })).toEqual(known);
  });

  it("a raw carry reduces the part's error to {name, message} and keeps the part's other members; a part without one rides whole", () => {
    const e = downloadError({ statusCode: 403, statusText: "Forbidden" });
    const n = () => createVercelNormalizer({ carryErrorText: true, carryOriginal: true });
    const sent = (part: object) => n().push(part).find((x) => x.type === "ext.vercel.unparsed");
    const brief = { name: "AI_DownloadError", message: "Failed to download a file: HTTP 403" };
    expect(sent({ type: "some-new-part", id: 7, meta: { a: [1] }, error: e })).toMatchObject({ native: { type: "some-new-part", id: 7, meta: { a: [1] }, error: brief } });
    expect(sent({ type: "some-new-part", id: 7, error: { message: "m", more: { b: 1 } } })).toMatchObject({ native: { type: "some-new-part", id: 7, error: { message: "m" } } });
    expect(sent(e)).toMatchObject({ native: brief });
  });

  it("a wrapper with a text of its own keeps it", () => {
    expect(streamTexts(new Error("The attachment could not be read.", { cause: downloadError({ statusCode: 403 }) }))).toEqual(both("The attachment could not be read."));
  });

  it("the same holds on a failed tool and on an invalid tool call", () => {
    const e = downloadError({ statusCode: 404, statusText: "Not Found" });
    const text = "Failed to download a file: HTTP 404";
    expect(toolDone(e)).toMatchObject({ outcome: "error", isError: true, errorText: text, content: [{ type: "text", text }] });
    expect(JSON.stringify(invalidCall(e))).toContain(text);
    for (const out of [toolDone(e), invalidCall(e)]) expect(JSON.stringify(out)).not.toContain(MARK);
  });
});

describe("error text: a thrown value that is not an Error gives a named member, never the whole value", () => {
  it("its message, else its error's message or its error text, else a fixed text", () => {
    const config = { headers: { authorization: MARK } };
    const cases: Array<[unknown, string]> = [
      [{ message: "Rate limited", config }, "Rate limited"],
      [{ error: { message: "Bad request", config }, config }, "Bad request"],
      [{ error: "denied", config }, "denied"],
      [{ error: { status: 500, config } }, "Unknown error"],
      [{ status: 401, config }, "Unknown error"],
      [{ message: { text: MARK } }, "Unknown error"],
      [[{ config }], "Unknown error"],
      [{}, "Unknown error"],
      [() => MARK, "Unknown error"],
    ];
    for (const [thrown, text] of cases) {
      expect(streamTexts(thrown), text).toEqual(both(text));
      expect(toolDone(thrown), text).toMatchObject({ errorText: text, content: [{ type: "text", text }] });
      expect(JSON.stringify([run([{ type: "error", error: thrown }]), toolDone(thrown), invalidCall(thrown)])).not.toContain(MARK);
    }
  });

  it("strings, Errors and other primitives read as before, and a member that throws gives the fixed text", () => {
    for (const [v, t] of [["plain text", "plain text"], [new Error("boom"), "boom"], [Object.assign(new Error("boom"), { config: MARK }), "boom"], [42, "42"], [null, "null"]] as const) expect(streamTexts(v)).toEqual(both(t));
    expect(streamTexts(undefined)).toEqual(both("undefined"));
    expect(streamTexts({ get message(): string { throw new Error(MARK); } })).toEqual(both("Unknown error"));
    const loop: Record<string, unknown> = {}; loop["error"] = loop; loop["cause"] = loop;
    expect(streamTexts(loop)).toEqual(both("Unknown error"));
  });
});

describe("error text: an error that cannot be read to the end gives a fixed text, and push() returns", () => {
  const text = `Failed to download ${URL_TEXT}: 403 Forbidden`;
  /** Every route an error can take, on one normalizer each; also that each run ends and closes. */
  const routes = (make: () => unknown): string => {
    const outs = [
      run([{ type: "error", error: make() }]),
      run([{ type: "tool-call", toolCallId: "t1", toolName: "x", input: {} }, { type: "tool-error", toolCallId: "t1", toolName: "x", input: {}, error: make() }]),
      run([{ type: "tool-call", toolCallId: "t1", toolName: "x", input: {}, invalid: true, error: make() }]),
      run([{ type: "tool-error", error: make() }]),
      run([{ type: "some-new-part", error: make() }]),
      run([make()]),
    ];
    for (const out of outs) expect(out.at(-1)?.type).toMatch(/^turn\./);
    return JSON.stringify(outs);
  };
  const thrower = (): never => {
    throw new Error(text);
  };
  const chain = (n: number, last: unknown): Error => {
    let e = last;
    for (let i = 0; i < n; i++) e = Object.assign(new Error(text), { cause: e });
    return e as Error;
  };
  const cases: Array<[string, () => unknown]> = [
    ["an error that is its own cause, last error and list", () => { const e = downloadError({ message: text }); return Object.assign(e, { cause: e, lastError: e, errors: [e, [e]] }); }],
    ["a chain 100,000 levels deep", () => chain(100_000, downloadError({ message: text }))],
    ["a list 100,000 long", () => Object.assign(new Error(text), { errors: [...Array.from({ length: 100_000 }, () => new Error("e")), downloadError({ message: text })] })],
    ["a list of 100,000 download errors and a long text", () => { const errors = Array.from({ length: 100_000 }, (_, i) => downloadError({ url: `https://f.example/${i}`, message: `m${i}` })); return Object.assign(new Error("x".repeat(200_000) + text), { errors }); }],
    ["lists of lists, wider than the walk's budget, the download error last read", () => { const wide = (n: number, of: () => unknown) => Object.assign(new Error(text), { errors: Array.from({ length: n }, of) }); const e = wide(300, () => wide(300, () => new Error("e"))); (e.errors as unknown[])[0] = downloadError({ message: text }); return e; }],
    ["a sparse list of the greatest length", () => Object.assign(new Error(text), { errors: new Array(4_294_967_295) })],
    ["a cause that is a new error on every read", () => { const fresh = (): Error => Object.defineProperty(new Error(text), "cause", { get: fresh }); return fresh(); }],
    ["a list whose iterator never ends", () => { const errors: unknown[] = [downloadError({ message: text })]; Object.defineProperty(errors, Symbol.iterator, { value: function* () { for (;;) yield new Error("e"); } }); return Object.assign(new Error(text), { errors }); }],
    ...["cause", "lastError", "errors", "name"].map((k): [string, () => unknown] => [`a ${k} that throws when read`, () => Object.defineProperty(new Error(text), k, { get: thrower })]),
    ["a download error whose status and url throw when read", () => Object.defineProperties(downloadError({ message: text }), { statusCode: { get: thrower }, url: { get: thrower } })],
    ["a proxy that throws on every trap", () => new Proxy(new Error(text), { get: thrower, has: thrower, getPrototypeOf: thrower, ownKeys: thrower, getOwnPropertyDescriptor: thrower })],
    ["a revoked proxy", () => { const r = Proxy.revocable(new Error(text), {}); r.revoke(); return r.proxy; }],
    ["a wrapper of a proxy that throws", () => Object.assign(new Error(text), { cause: new Proxy({}, { get: thrower }) })],
    ["a message that reads differently the second time", () => { let n = 0; return Object.defineProperty(downloadErrorFree(), "message", { get: () => (n++ === 0 ? "clean" : text) }); }],
  ];
  const downloadErrorFree = () => new Error("clean");

  // The limits of time only end a run that hangs. What bounds the work is a fixed number of reads, and on Node 22 a busy
  // machine takes many seconds for that number.
  for (const [name, make] of cases)
    it(name, () => {
      const out = routes(make);
      expect(out).not.toContain(MARK);
    }, 120_000);

  it("an error that never ends is walked once for each event, and only up to the limit", () => {
    let reads = 0;
    const endless = (): Error => Object.defineProperty(new Error("next"), "cause", { get: () => (reads++, endless()) });
    for (const carryErrorText of [true, false]) {
      const n = createVercelNormalizer({ carryErrorText });
      n.push({ type: "start" });
      reads = 0;
      n.push({ type: "error", error: endless() });
      expect(reads).toBeGreaterThan(1_000);
      expect(reads).toBeLessThanOrEqual(50_000);
    }
  }, 120_000);

  it("a value not read to the end gives the neutral text, not the download one, unless the download error was found", () => {
    const endless = (): Error => Object.defineProperty(new Error("next"), "cause", { get: endless });
    const inner = downloadError({ statusCode: 403, statusText: "Forbidden" });
    const known = both("Failed to download a file: HTTP 403");
    expect(streamTexts(endless())).toEqual(both("Unknown error"));
    const many = Array.from({ length: 40_000 }, (_, i) => downloadError({ url: `https://f.example/${i}`, message: `m-${i}-` }));
    expect(streamTexts(Object.assign(new Error("x".repeat(2_000_000)), { errors: many }))).toEqual(both("Unknown error")); // too much to compare
    expect(streamTexts(Object.assign(new Error("something else"), { cause: endless(), errors: [inner] }))).toEqual(both("Unknown error"));
    expect(streamTexts(Object.assign(new Error(`wrapped: ${inner.message}`), { cause: endless(), errors: [inner] }))).toEqual(known);
    expect(streamTexts(Object.defineProperty(downloadError({ statusCode: 403, statusText: "Forbidden" }), "cause", { get: endless }))).toEqual(known);
  }, 120_000);

  it("a member that throws does not lose the error: the turn still closes as an error, with the fixed text", () => {
    for (const k of ["cause", "code", "isRetryable"]) {
      const out = run([{ type: "error", error: Object.defineProperty(new Error("boom"), k, { get: thrower }) }]);
      expect(out.filter((e) => e.type === "error" || e.type === "turn.error").map((e) => ("message" in e ? e.message : "")), k).toEqual(both(k === "cause" ? "Unknown error" : "boom"));
    }
  });
});
