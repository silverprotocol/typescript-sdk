/**
 * What an ADK event holds that this package does not know never vanishes without
 * a sign (SPEC.md §8.0, graceful degradation). A part of which nothing can be
 * mapped goes out as it came, less credentials. A member beside known ones is
 * left out, and one non-terminal `error` event with a fixed text says so, at most
 * once per turn: it names nothing and holds nothing of the event. Everything the
 * package does know maps as it would without it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgEvent, JsonValue, NORMALIZER_ERROR_MESSAGE, reduce, StreamAssembler, toJsonValueSafe } from "@silverprotocol/core";
import { describe, expect, it, vi } from "vitest";
import { createAdkNormalizer } from "./index.js";
import { holdsUnknownNative, UNKNOWN_NATIVE_MESSAGE } from "./unknown-native.js";

type Obj = { [k: string]: unknown };
const NAME = "aFutureMember";
const VALUE = "a-future-value";
const NEW: Obj = { [NAME]: VALUE };

const ev = (parts: unknown[], more: Obj = {}): Obj => ({ invocationId: "inv", author: "agent", content: { role: "model", parts }, ...more });
const hi = [{ text: "Hi." }];
const last = { turnComplete: true, finishReason: "STOP" };
const call = ev([{ functionCall: { id: "c1", name: "look", args: { q: 1 } } }]);

const run = (events: unknown[], options: { hostCompletion?: boolean; carryOriginal?: boolean } = {}): AgEvent[] => {
  const n = createAdkNormalizer({ invokeId: "i", ...options });
  const out = events.flatMap((e) => n.push(toJsonValueSafe(e)));
  return [...out, ...n.flush()];
};
const ORIGINAL = { carryOriginal: true };
const isSign = (e: AgEvent) => e.type === "error" && e.message === UNKNOWN_NATIVE_MESSAGE;
const signs = (out: AgEvent[]) => out.filter(isSign);
/** The stream without the sign, renumbered. */
const others = (out: AgEvent[]) => out.filter((e) => !isSign(e)).map((e, seq) => ({ ...e, seq }));

/** Each place of an event that can hold a member the package does not know:
 *  the events, given that member (or none, for the control). */
const PLACES: { readonly [place: string]: (x: Obj) => Obj[] } = {
  "the event": (x) => [ev(hi, { ...last, ...x })],
  "an event without content": (x) => [{ invocationId: "inv", author: "agent", ...x }],
  "a streamed chunk": (x) => [ev(hi, { partial: true, ...x }), ev(hi, last)],
  "the content": (x) => [{ ...ev([], last), content: { role: "model", parts: hi, ...x } }],
  "a part with a text": (x) => [ev([{ text: "Hi.", ...x }], last)],
  "a part with a thought": (x) => [ev([{ text: "Hm.", thought: true, ...x }, ...hi], last)],
  "a part whose text repeats the stream": (x) => [ev(hi, { partial: true }), ev([{ text: "Hi.", ...x }], last)],
  "a function call": (x) => [ev([{ functionCall: { id: "c1", name: "look", args: {}, ...x } }])],
  "a function response": (x) => [call, ev([{ functionResponse: { id: "c1", name: "look", response: { a: 1 }, ...x } }])],
  "inline data": (x) => [ev([{ inlineData: { mimeType: "image/png", data: "AAAA", ...x } }], last)],
  "file data": (x) => [ev([{ fileData: { fileUri: "gs://b/f", mimeType: "text/plain", ...x } }], last)],
  "executable code": (x) => [ev([{ executableCode: { code: "1", language: "PYTHON", ...x } }], last)],
  "a code result": (x) => [ev([{ codeExecutionResult: { outcome: "OUTCOME_OK", output: "1", ...x } }], last)],
  "the actions": (x) => [ev(hi, { ...last, actions: { stateDelta: { k: 1 }, ...x } })],
  "a confirmation request": (x) => [call, ev(hi, { actions: { requestedToolConfirmations: { c1: { hint: "ok?", ...x } } } })],
  "the usage": (x) => [ev(hi, { ...last, usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2, ...x } })],
  "the grounding": (x) => [ev(hi, { ...last, groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.example", title: "A" } }], ...x } })],
  "a grounding chunk": (x) => [ev(hi, { ...last, groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.example", title: "A" }, ...x }] } })],
  "a grounding source": (x) => [ev(hi, { ...last, groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.example", title: "A", ...x } }] } })],
  "a transcription": (x) => [{ invocationId: "inv", author: "agent", outputTranscription: { text: "Hi.", finished: true, ...x } }],
};

describe("a member the package does not know", () => {
  it.each(Object.entries(PLACES))("in %s: one sign that names nothing, and the rest maps as without it", (_place, make) => {
    const out = run(make(NEW));
    expect(signs(out)).toHaveLength(1);
    expect(JSON.stringify(out)).not.toContain(NAME);
    expect(JSON.stringify(out)).not.toContain(VALUE);
    const control = run(make({}));
    expect(signs(control)).toEqual([]);
    expect(others(out)).toEqual(control);
    expect(reduce(out).needsResync).toBe(false);
  });

  it("an event of Python's spelling that was not mapped first raises the sign too", () => {
    expect(signs(run([ev(hi, { turn_complete: true })]))).toHaveLength(1);
  });

  it("a member that is null or empty holds nothing and raises no sign", () => {
    for (const nothing of [null, "", [], {}]) expect(signs(run([ev([{ text: "Hi.", [NAME]: nothing }], { ...last, [NAME]: nothing })])), JSON.stringify(nothing)).toEqual([]);
  });
});

/** The blocks that carry something as it came. */
const carried = (out: AgEvent[]) => out.flatMap((e) => (e.type === "content.block" && Reflect.get(Object(e.block), "type") === "provider-raw" ? [Reflect.get(Object(e.block), "raw")] : []));

describe("a part the package does not know", () => {
  it.each<[string, JsonValue]>([
    ["an object with an unknown member", { [NAME]: { deep: [VALUE, null, 1] } }],
    ["a text in place of the part", VALUE],
    ["a list in place of the part", [VALUE]],
    ["a thought that holds only an unknown member", { thought: true, [NAME]: VALUE }],
    ["a call in Python's spelling", { function_call: { id: "c", name: "look", args: { q: VALUE } } }],
  ])("%s: with carryOriginal it goes out as it came, in one block, and nothing says that it was left out", (_label, part) => {
    const out = run([ev([part], last)], ORIGINAL);
    expect(carried(out)).toEqual([part]);
    expect(signs(out)).toEqual([]);
    expect(out.map((e) => e.type)).toEqual(["turn.start", "message.start", "content.block", "message.end", "turn.done"]);
    expect(out.at(-1)).toMatchObject({ outcome: { type: "success" }, finishReason: "stop" });
    for (const e of out) expect(AgEvent.safeParse(e).success, e.type).toBe(true);
    const fold = reduce(out);
    expect(fold.needsResync).toBe(false);
    expect(JSON.stringify(fold.result.messages)).toContain(VALUE);
  });

  it("beside a text it leaves the text alone, also in the middle of a streamed answer", () => {
    expect(run([ev([NEW, ...hi], last)]).filter((e) => e.type !== "content.block").map((e, seq) => ({ ...e, seq }))).toEqual(run([ev(hi, last)]));
    const out = run([ev([{ text: "Hel" }], { partial: true }), ev([NEW], { partial: true }), ev([{ text: "lo" }], { partial: true }), ev([{ text: "Hello" }], last)], ORIGINAL);
    expect(carried(out)).toEqual([NEW]);
    expect(out.flatMap((e) => (e.type === "text.delta" ? [e.delta] : [])).join("")).toBe("Hello");
  });

  it("after the turn's close it does not vanish either", () => {
    const out = run([ev(hi, last), ev([NEW])]);
    expect(carried(out).length + signs(out).length).toBe(1);
    expect(reduce(out).needsResync).toBe(false);
  });

  it("carries no credential: ADK's own objects, its credential replies, its own state entries and the relay's bookkeeping are removed at any depth", () => {
    const SECRET = "a-planted-secret";
    const credential = { authType: "oauth2", oauth2: { clientId: "public-id", clientSecret: SECRET, accessToken: SECRET, codeVerifier: SECRET } };
    const part = {
      [NAME]: {
        kept: VALUE,
        list: [credential],
        reply: { name: "adk_request_credential", response: { anything: SECRET } },
        state: { "adk_oauth_state:id": SECRET, "adk_oauth_credential:id": SECRET, "adk_oauth_credential:object": credential, "__adk_internal_x": SECRET, "user:__adk_internal_x": SECRET, plain: 1 },
        meta: { "a2a:request": { token: SECRET }, "a2a:response": SECRET, "a2a:error": SECRET, own: 2 },
      },
    };
    const out = run([ev([part], last)], ORIGINAL);
    expect(carried(out)).toEqual([
      {
        [NAME]: {
          kept: VALUE,
          list: [{ authType: "oauth2", oauth2: { clientId: "public-id" } }],
          reply: { name: "adk_request_credential", response: {} },
          state: { plain: 1 },
          meta: { own: 2 },
        },
      },
    ]);
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(JSON.stringify(reduce(out))).not.toContain(SECRET);
  });

  it("carries no copy of a failure's message that the package leaves out elsewhere", () => {
    const failure = { invocationId: "inv", author: "remote", errorCode: "A2A_CLIENT_ERROR", errorMessage: "a-planted-address" };
    const out = run([failure, ev([{ function_response: { id: "c", name: "ask", response: { error: "a-planted-address", other: VALUE } } }])], ORIGINAL);
    expect(JSON.stringify(out)).not.toContain("a-planted-address");
    expect(JSON.stringify(carried(out))).toContain(VALUE);
  });
});

describe("a known member of a type the package does not read", () => {
  it.each<[string, Obj[]]>([
    ["a text that is a number", [ev([{ text: 5 }], last)]],
    ["a thought flag that is a text", [ev([{ text: "Hi.", thought: VALUE }], last)]],
    ["content that is a text", [ev([], { ...last, content: VALUE })]],
    ["an author that is an object", [ev(hi, { ...last, author: NEW })]],
    ["a response that is a text", [call, ev([{ functionResponse: { id: "c1", name: "look", response: VALUE } }])]],
    ["actions that are a list", [ev(hi, { ...last, actions: [VALUE] })]],
  ])("%s: one sign", (_label, events) => {
    const out = run(events);
    expect(signs(out)).toHaveLength(1);
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });
});

describe("a malformed value that raises the sign", () => {
  const list = [VALUE];
  it.each<[string, Obj]>([
    ["an invocationId", ev(hi, { ...last, invocationId: list })],
    ["a thoughtSignature", ev([{ text: "Hi.", thoughtSignature: list }], last)],
    ["a call's id", ev([{ functionCall: { id: list, name: "look", args: {} } }])],
  ])("%s", (_label, native) => {
    const out = run([native]);
    expect(signs(out)).toHaveLength(1);
    expect(JSON.stringify(others(out))).not.toContain(VALUE);
  });

  it("never reaches the stream: every member of a full event, given every wrong type", () => {
    const MARK = 987_654;
    const full: Obj[] = [
      { ...ev([{ text: "Hi.", thoughtSignature: "s" }, { text: "Hm.", thought: true }, { functionCall: { id: "c1", name: "look", args: {} } }, { inlineData: { mimeType: "image/png", data: "AAAA", displayName: "d" } }, { fileData: { fileUri: "gs://b/f", mimeType: "text/plain", displayName: "d" } }, { executableCode: { code: "1", language: "PYTHON" } }, { codeExecutionResult: { outcome: "OUTCOME_OK", output: "1" } }]), id: "e", interrupted: false, longRunningToolIds: ["c1"],
        actions: { stateDelta: { k: 1 }, transferToAgent: "b", escalate: true, requestedToolConfirmations: { c1: { hint: "h", confirmed: false } }, requestedAuthConfigs: { c2: { credentialKey: "k" } } },
        groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.example", title: "A" } }], groundingSupports: [{ groundingChunkIndices: [0], confidenceScores: [1], segment: { startIndex: 0, endIndex: 2, text: "Hi" } }], searchEntryPoint: { renderedContent: "<p>" } },
        outputTranscription: { text: "Hi.", finished: true } },
      ev(hi, { ...last, usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2, cachedContentTokenCount: 1, thoughtsTokenCount: 1, toolUsePromptTokenCount: 1 }, safetyRatings: [{ category: "c", probability: "LOW", blocked: false }] }),
      { invocationId: "inv", author: "agent", promptFeedback: { blockReason: "SAFETY", safetyRatings: [{ category: "c", probability: "HIGH", score: 1, blocked: true }] } },
    ];
    const found = new Set<string>();
    let cases = 0;
    const visit = (native: Obj, holder: Obj, path: string): void => {
      for (const [name, member] of Object.entries(holder)) {
        const at = Array.isArray(holder) ? `${path}[]` : `${path}.${name}`;
        for (const odd of [MARK, VALUE, [VALUE], { odd: VALUE }]) {
          if (typeof odd === typeof member && Array.isArray(odd) === Array.isArray(member)) continue;
          cases++;
          holder[name] = odd;
          const out = run([native]);
          if (signs(out).length > 0 && (JSON.stringify(others(out)).includes(VALUE) || JSON.stringify(others(out)).includes(String(MARK)))) found.add(`${at}: ${Array.isArray(odd) ? "list" : typeof odd}`);
        }
        holder[name] = member;
        if (typeof member === "object" && member !== null) visit(native, member as Obj, at);
      }
    };
    for (const native of full) visit(native, native, "");
    expect(cases).toBeGreaterThan(200);
    expect([...found]).toEqual([]);
  });
});

describe("how often the sign comes", () => {
  it("a new member on every chunk of a long stream gives one", () => {
    const chunks = Array.from({ length: 300 }, (_, i) => ev([{ text: `w${i} ` }], { partial: true, ...NEW }));
    const whole = ev([{ text: chunks.map((_, i) => `w${i} `).join("") }], { ...last, ...NEW });
    const out = run([...chunks, whole]);
    expect(signs(out)).toHaveLength(1);
    expect(out.filter((e) => e.type === "text.delta")).toHaveLength(300);
  });

  it("each turn has its own, with its turn's id", () => {
    const next = { invocationId: "inv-2" };
    const out = run([ev(hi, { partial: true, ...NEW }), ev(hi, { ...last, ...NEW }), ev(hi, { ...next, ...NEW }), ev([{ text: "Hi.", ...NEW }], { ...next, ...last })]);
    expect(signs(out)).toHaveLength(2);
    expect(signs(out).map((e) => Reflect.get(e, "turnId"))).toEqual(out.flatMap((e) => (e.type === "turn.start" ? [e.turnId] : [])));
  });

  it("with two turns open, the sign names the turn of its event", () => {
    const first = ev(hi, { partial: true });
    const out = run([first, ev(hi, { partial: true, invocationId: "inv-2" }), { ...first, ...NEW }]);
    expect(signs(out).map((e) => Reflect.get(e, "turnId"))).toEqual(["turn_i_inv"]);
  });

  it("between two turns there is one until the next turn opens", () => {
    // ADK repeats a bare `interrupted` after a generation it closed; it opens no turn.
    const closed = ev(hi, { interrupted: true, turnComplete: true });
    const repeat = { invocationId: "inv", author: "agent", interrupted: true };
    const out = run([closed, { ...repeat, ...NEW }]);
    expect(signs(out)).toHaveLength(1);
    expect(others(out)).toEqual(run([closed, repeat]));
    expect(signs(run([{ ...closed, ...NEW }, { ...repeat, ...NEW }]))).toHaveLength(1);
    const again = run([closed, { ...repeat, ...NEW }, closed, { ...repeat, ...NEW }]);
    expect(signs(again)).toHaveLength(2);
  });

  it("an event after the turn's close brings no second one", () => {
    const late = { invocationId: "inv", author: "agent", ...NEW };
    expect(signs(run([ev(hi, { ...last, ...NEW }), late, late]))).toHaveLength(1);
    expect(signs(run([ev(hi, last), late, late]))).toHaveLength(1);
    // Only when another turn opened in between is there one more, for the closed turn.
    expect(signs(run([ev(hi, { ...last, ...NEW }), ev(hi, { invocationId: "inv-2", partial: true }), late, late]))).toHaveLength(2);
  });

  it("nothing about it is kept for a turn that has closed, however it closed", () => {
    // Every entry the normalizer's sets still hold after many turns, with and without the new member.
    const held = (more: Obj, close: (i: number) => Obj[]): number => {
      const sets: Array<Set<unknown>> = [];
      const Native = globalThis.Set;
      vi.stubGlobal(
        "Set",
        class<T> extends Native<T> {
          constructor(items?: Iterable<T> | null) {
            super(items);
            sets.push(this);
          }
        },
      );
      try {
        const n = createAdkNormalizer({ invokeId: "i" });
        let given = 0;
        for (let i = 0; i < 200; i++) for (const e of [ev(hi, { invocationId: `inv-${i}`, partial: true, ...more }), ...close(i)]) given += signs(n.push(toJsonValueSafe(e))).length;
        expect(given).toBe(more === NEW ? 200 : 0);
        return sets.reduce((sum, set) => sum + set.size, 0);
      } finally {
        vi.unstubAllGlobals();
      }
    };
    const closes: { readonly [how: string]: (i: number) => Obj[] } = {
      "an answer": (i) => [ev(hi, { invocationId: `inv-${i}`, ...last })],
      "an interruption": (i) => [{ invocationId: `inv-${i}`, author: "agent", interrupted: true }, { invocationId: `inv-${i}`, author: "agent", turnComplete: true }],
      "an error that ends the run": () => [{ type: "__host_error__", code: "E", message: "m" }],
      "a stop": (i) => [{ invocationId: `inv-${i}`, author: "agent", errorCode: "INVOCATION_ABORTED", errorMessage: "m" }],
    };
    for (const [how, close] of Object.entries(closes)) expect(held(NEW, close), how).toBe(held({}, close));
    // The control: turns that stay open are kept.
    expect(held(NEW, () => [])).toBe(held({}, () => []) + 200);
  });

  it("a native that cannot be mapped does not bring it back in the same turn", () => {
    const n = createAdkNormalizer({ invokeId: "i" });
    const out = n.push(toJsonValueSafe(ev(hi, { partial: true, ...NEW })));
    // No input is known to make a mapping fail, so the failure is made here.
    const failing = vi.spyOn(StreamAssembler.prototype, "contentBlock").mockImplementationOnce(() => {
      throw new TypeError("x");
    });
    out.push(...n.push(toJsonValueSafe(ev([{ toolCall: { id: "t" } }], { partial: true }))));
    failing.mockRestore();
    out.push(...n.push(toJsonValueSafe(ev([{ text: " There." }], { partial: true, ...NEW }))), ...n.flush());
    expect(signs(out)).toHaveLength(1);
    expect(out.filter((e) => e.type === "error" && e.message === NORMALIZER_ERROR_MESSAGE)).toHaveLength(1);
  });

  it("a whole native the package cannot read keeps its own sign, every time", () => {
    const foreign = { kind: "not an ADK event" };
    const out = run([foreign, foreign]);
    expect(out.map((e) => e.type)).toEqual(["ext.google.unparsed", "ext.google.unparsed"]);
    expect(signs(out)).toEqual([]);
  });
});

describe("what raises no sign", () => {
  it("no recorded ADK event holds anything the package does not know", () => {
    const e2e = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "e2e");
    let files = 0;
    let events = 0;
    for (const root of ["corpus", "fixtures"]) {
      for (const entry of readdirSync(join(e2e, root), { recursive: true, encoding: "utf8" })) {
        if (!/adk.*native\.json$/.test(entry)) continue;
        const natives: JsonValue = JsonValue.parse(JSON.parse(readFileSync(join(e2e, root, entry), "utf8")));
        files++;
        for (const native of Array.isArray(natives) ? natives : [natives]) {
          // The host's own completion event stands at the end of some recordings.
          if (JSON.stringify(native) === '{"type":"__host_complete__"}') continue;
          events++;
          expect(holdsUnknownNative(native), entry).toBe(false);
        }
      }
    }
    expect(files).toBeGreaterThan(100);
    expect(events).toBeGreaterThan(1000);
  });

  it("the members Google declares and the package leaves out", () => {
    const declared = { id: "e1", timestamp: 1, goAway: { timeLeft: "5s" }, liveSessionId: "s", liveSessionResumptionUpdate: { newHandle: "h", resumable: true } };
    const usage = { promptTokenCount: 1, trafficType: "ON_DEMAND", cacheTokensDetails: [{ modality: "TEXT", tokenCount: 1, ...NEW }] };
    const groundingMetadata = { webSearchQueries: ["q"], groundingChunks: [{ web: { uri: "https://a.example", title: "A", domain: "a.example" } }] };
    expect(signs(run([ev(hi, { ...last, ...declared, usageMetadata: usage, groundingMetadata })]))).toEqual([]);
    // What ADK adds to the event of a workflow node that failed (its NodeErrorEvent).
    const failed = { invocationId: "inv", author: "node", nodeInfo: { path: "w@1/node@1" }, errorCode: "UNKNOWN_ERROR", errorMessage: "m", isNodeError: true, errorType: "TypeError", attemptCount: 1 };
    expect(signs(run([failed]))).toEqual([]);
    // A Live session's counts per kind: only what Google declares, and the name of the rest is told elsewhere.
    const live = run([ev(hi, { turnComplete: true, usageMetadata: { promptTokenCount: 1, responseTokenCount: 1, totalTokenCount: 2, responseTokensDetails: [{ modality: "AUDIO", tokenCount: 1, ...NEW }] } })]);
    expect(JSON.stringify(live)).not.toContain(VALUE);
    expect(signs(live)).toEqual([]);
  });
});

describe("odd input", () => {
  const cycle: Obj = {};
  cycle["self"] = cycle;
  let deep: Obj = {};
  for (let i = 0; i < 100_000; i++) deep = { a: deep };
  const gone = Proxy.revocable({}, {});
  gone.revoke();
  const fails = () => {
    throw new Error(VALUE);
  };
  const ODD: { readonly [name: string]: unknown } = {
    undefined: undefined, null: null, number: 1, NaN: Number.NaN, text: "x", boolean: true, bigint: 10n, symbol: Symbol("s"), function: () => 1, list: [], object: {},
    "invalid date": new Date(Number.NaN), map: new Map([[1, 2]]), error: new Error("e"), cycle, deep, getter: Object.defineProperty({}, "x", { enumerable: true, get: fails }),
    "revoked proxy": gone.proxy, toJSON: { toJSON: fails }, bytes: new Uint8Array(3), "no prototype": Object.create(null), "lone surrogate": "\ud800", "sparse list": Array(3),
    __proto__member: JSON.parse('{"__proto__":{"a":1}}'),
  };
  const WHERE: { readonly [place: string]: (v: unknown) => unknown } = {
    "the native": (v) => v,
    content: (v) => ev([], { content: v }),
    parts: (v) => ({ ...ev([]), content: { role: "model", parts: v } }),
    part: (v) => ev([v]),
    ...Object.fromEntries(["text", "thought", "functionCall", "functionResponse", "inlineData", "fileData", "executableCode", "codeExecutionResult", "toolCall", NAME].map((k) => [`part.${k}`, (v: unknown) => ev([{ [k]: v }])])),
    ...Object.fromEntries(["invocationId", "author", "partial", "turnComplete", "finishReason", "errorCode", "errorMessage", "usageMetadata", "groundingMetadata", "actions", "longRunningToolIds", "customMetadata", "outputTranscription", "nodeInfo", NAME].map((k) => [`event.${k}`, (v: unknown) => ev(hi, { [k]: v })])),
  };
  it.each(Object.entries(WHERE))("in %s: push() and flush() never throw, and the next event still maps", (_place, make) => {
    for (const [name, value] of Object.entries(ODD)) {
      const n = createAdkNormalizer({ invokeId: "i" });
      const push = (native: unknown) => Reflect.apply(n.push, n, [native]) as AgEvent[];
      let out: AgEvent[] = [];
      expect(() => (out = push(make(value))), name).not.toThrow();
      expect(JSON.stringify(out), name).not.toContain(VALUE);
      const after = push(ev([{ text: "after" }], { invocationId: "inv-2" }));
      expect(after.some((e) => e.type === "text.delta" && e.delta === "after"), name).toBe(true);
      expect(() => n.flush(), name).not.toThrow();
    }
  });
});
