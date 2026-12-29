import { describe, expect, it } from "vitest";
import { isDeepStrictEqual } from "node:util";
import { checkAgInput as check } from "./input-check.js";
import { AgInput, AGJSON_VERSION, type JsonValue } from "./agjson.js";

/** Every input in this file is one of an earlier revision, which a receiver serves by that revision's own rules. */
const EARLIER = "1.0.0-rc.8";
const checkAgInput = (raw: unknown) => check(raw, { serves: [EARLIER] });

const ENV = { protocol: "agjson", version: EARLIER, threadId: "th", turnId: "t" };
const start = (extra: Record<string, unknown>) => ({ ...ENV, kind: "start", messages: [], ...extra });
const reject = (raw: unknown) => {
  const r = checkAgInput(raw);
  if (r.ok) throw new Error(`accepted: ${JSON.stringify(raw)}`);
  return { code: r.code, path: r.path };
};

describe("checkAgInput — draft.4 §0.2, workspace#20 decision 6 (§10 item N, input leg)", () => {
  it("(1) an undefined AgHitlAnswer status → unknown-value at its path", () => {
    expect(reject({ ...ENV, kind: "resume", answers: [{ askId: "a", status: "resolved" }, { askId: "b", status: "zz" }] })).toEqual({ code: "unknown-value", path: ["answers", 1, "status"] });
  });

  it("(2) an undefined kind → unknown-value at [kind]", () => {
    expect(reject({ ...ENV, kind: "zz" })).toEqual({ code: "unknown-value", path: ["kind"] });
  });

  it("(3) an undefined reasoning mode → unknown-value at its path; effort is an open string and passes", () => {
    expect(reject(start({ run: { reasoning: { mode: "xhigh" } } }))).toEqual({ code: "unknown-value", path: ["run", "reasoning", "mode"] });
    const passed = checkAgInput(start({ run: { reasoning: { mode: "enabled", effort: "xhigh" } } }));
    expect(passed.ok).toBe(true);
    expect(passed.ok ? (JSON.parse(JSON.stringify(passed.input)) as { run: { reasoning: { effort: string } } }).run.reasoning.effort : undefined).toBe("xhigh");
  });

  it("(4) an undefined AgBlock type inside messages, run.system, run.context or results[].content → unknown-value at that type", () => {
    const zz = [{ type: "text", text: "a" }, { type: "zz" }];
    expect(reject(start({ messages: [{ id: "m", role: "user", content: zz }] }))).toEqual({ code: "unknown-value", path: ["messages", 0, "content", 1, "type"] });
    expect(reject(start({ run: { system: zz } }))).toEqual({ code: "unknown-value", path: ["run", "system", 1, "type"] });
    expect(reject(start({ run: { context: zz } }))).toEqual({ code: "unknown-value", path: ["run", "context", 1, "type"] });
    expect(reject({ ...ENV, kind: "tool-result", results: [{ toolCallId: "c", content: zz }] })).toEqual({ code: "unknown-value", path: ["results", 0, "content", 1, "type"] });
  });

  it("an undefined value in a closed set inside a known block, or in a union's enum branch, is unknown-value too", () => {
    expect(reject(start({ messages: [{ id: "m", role: "user", content: [{ type: "code-result", outcome: "zz", output: "" }] }] }))).toEqual({ code: "unknown-value", path: ["messages", 0, "content", 0, "outcome"] });
    expect(reject(start({ run: { toolChoice: "zz" } }))).toEqual({ code: "unknown-value", path: ["run", "toolChoice"] });
    expect(reject(start({ run: { toolChoice: { type: "zz", name: "t" } } }))).toEqual({ code: "unknown-value", path: ["run", "toolChoice", "type"] });
    expect(reject(start({ messages: [{ id: "m", role: "zz", content: [] }] }))).toEqual({ code: "unknown-value", path: ["messages", 0, "role"] });
  });

  it("(5)(6)(7) a wrong JSON type or a missing value is malformed, never unknown-value", () => {
    expect(reject({ ...ENV, kind: 9 })).toEqual({ code: "malformed", path: ["kind"] });
    expect(reject({ ...ENV })).toEqual({ code: "malformed", path: ["kind"] });
    expect(reject({ ...ENV, kind: "resume", answers: [{ askId: "a" }] })).toEqual({ code: "malformed", path: ["answers", 0, "status"] });
    expect(reject(start({ capabilities: { hitl: { grantModes: {} } } }))).toEqual({ code: "malformed", path: ["capabilities", "hitl", "grantModes"] });
    expect(reject(start({ run: { reasoning: { mode: "enabled", effort: 3 } } }))).toEqual({ code: "malformed", path: ["run", "reasoning", "effort"] });
    // A union value of neither branch's JSON type: malformed, at the union.
    expect(reject(start({ run: { toolChoice: 5 } }))).toEqual({ code: "malformed", path: ["run", "toolChoice"] });
    // A block that matched the array branch but has a wrong-typed member: malformed at that member.
    expect(reject(start({ run: { system: [{ type: "text", text: 5 }] } }))).toEqual({ code: "malformed", path: ["run", "system", 0, "text"] });
    // grantModeId on a non-resolved answer fails the answer's refinement: malformed.
    expect(reject({ ...ENV, kind: "resume", answers: [{ askId: "a", status: "declined", grantModeId: "g" }] }).code).toBe("malformed");
    for (const notAnInput of [null, "start", [ENV], 7]) expect(reject(notAnInput).code).toBe("malformed");
  });

  it("(8) another major version → major-mismatch at [version], checked before anything else", () => {
    expect(reject({ ...ENV, version: "2.0.0", kind: "start", messages: [] })).toEqual({ code: "major-mismatch", path: ["version"] });
    expect(reject({ ...ENV, version: "2.0.0", kind: "zz" })).toEqual({ code: "major-mismatch", path: ["version"] });
    expect(check({ ...ENV, version: "1.9.0", kind: "start", messages: [] }).ok).toBe(true);
    expect(reject({ ...ENV, version: "latest", kind: "start", messages: [] })).toEqual({ code: "malformed", path: ["version"] });
  });

  it("(9)(10) unknown fields are accepted and returned intact at every depth (answers, capabilities top-level and nested)", () => {
    const resume = { ...ENV, kind: "resume", answers: [{ askId: "a", status: "resolved", zzExtra: { k: 1 } }] };
    const r1 = checkAgInput(structuredClone(resume));
    expect(r1.ok && isDeepStrictEqual(r1.input, resume)).toBe(true);
    const caps = start({ capabilities: { zzTop: true, hitl: { ask: true, zzNested: [1] }, streaming: { partialMessages: true, zz: "x" } }, zzEnvelope: 1 });
    const r2 = checkAgInput(structuredClone(caps));
    expect(r2.ok && isDeepStrictEqual(r2.input, caps)).toBe(true);
  });

  it("the accepted input is a copy: the input is never mutated and shares no object with the result; __proto__ never selects a prototype", () => {
    const input = start({ messages: [{ id: "m", role: "user", content: [{ type: "text", text: "a" }] }] });
    const before = structuredClone(input);
    const r = checkAgInput(input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    (r.input as unknown as { messages: { id: string }[] }).messages[0]!.id = "mutated";
    expect(isDeepStrictEqual(input, before)).toBe(true);
    const polluted = JSON.parse(`{"protocol":"agjson","version":"${AGJSON_VERSION}","threadId":"th","turnId":"t","kind":"start","messages":[],"__proto__":{"polluted":true}}`);
    const r2 = checkAgInput(polluted);
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(Object.getPrototypeOf(r2.input)).toBe(Object.prototype);
      expect(Object.hasOwn(r2.input, "__proto__")).toBe(false);
    }
  });

  it("a live, non-JSON input (undefined member, Date) is malformed at [] before the schema runs", () => {
    expect(reject({ ...start({}), state: { when: new Date(0) } })).toEqual({ code: "malformed", path: [] });
    expect(reject({ ...start({}), metadata: { k: undefined } })).toEqual({ code: "malformed", path: [] });
  });

  it("resume.uiActions reports the member that is actually wrong (surface first, then its own discriminant)", () => {
    const ui = (a: Record<string, unknown>) => ({ ...ENV, kind: "resume", uiActions: [{ surfaceId: "s1", ...a }] });
    // protocol's vector: a non-string url is a wrong JSON type → malformed, at the url.
    expect(reject(ui({ surface: "mcp-app", method: "ui/open-link", params: { url: 5 } }))).toEqual({ code: "malformed", path: ["uiActions", 0, "params", "url"] });
    // an undefined method of a defined surface → unknown-value at the method, not at `surface`.
    expect(reject(ui({ surface: "mcp-app", method: "zz", params: {} }))).toEqual({ code: "unknown-value", path: ["uiActions", 0, "method"] });
    expect(reject(ui({ surface: "mcp-app", params: {} }))).toEqual({ code: "malformed", path: ["uiActions", 0, "method"] });
    expect(reject(ui({ surface: "mcp-app", method: "ui/request-display-mode", params: { mode: "modal" } }))).toEqual({ code: "unknown-value", path: ["uiActions", 0, "params", "mode"] });
    expect(reject(ui({ surface: "a2ui", a2uiMessage: "action", sourceComponentId: "c", timestamp: "t", context: {} }))).toEqual({ code: "malformed", path: ["uiActions", 0, "name"] });
    expect(reject(ui({ surface: "a2ui", a2uiMessage: "zz" }))).toEqual({ code: "unknown-value", path: ["uiActions", 0, "a2uiMessage"] });
    expect(reject(ui({ surface: "openai-app", method: "callTool", name: "n", args: {} }))).toEqual({ code: "malformed", path: ["uiActions", 0, "callId"] });
    expect(reject(ui({ surface: "openai-app", method: "requestDisplayMode", mode: "modal", requestId: "r" }))).toEqual({ code: "unknown-value", path: ["uiActions", 0, "mode"] });
    // an undefined surface → unknown-value at `surface`; a wrong-typed one → malformed.
    expect(reject(ui({ surface: "zz" }))).toEqual({ code: "unknown-value", path: ["uiActions", 0, "surface"] });
    expect(reject(ui({ surface: 9 }))).toEqual({ code: "malformed", path: ["uiActions", 0, "surface"] });
    // and a valid interaction still passes, unknown fields intact.
    const ok = ui({ surface: "mcp-app", method: "ui/open-link", params: { url: "https://x.example", zz: 1 } });
    const r = checkAgInput(structuredClone(ok));
    expect(r.ok && isDeepStrictEqual(r.input, ok)).toBe(true);
  });

  it("several problems: malformed beats unknown-value, whatever the order (flipped from first-issue-wins)", () => {
    expect(reject({ ...ENV, kind: "resume", answers: [{ askId: "a", status: "zz" }, { askId: 1, status: "resolved" }] })).toEqual({ code: "malformed", path: ["answers", 1, "askId"] });
    expect(reject({ ...ENV, kind: "resume", answers: [{ askId: 1, status: "resolved" }, { askId: "a", status: "zz" }] })).toEqual({ code: "malformed", path: ["answers", 0, "askId"] });
  });

  describe("capabilities.uiResources.viewMessageTurns (draft.4 view-message turns)", () => {
    it("an MCP-shaped object where the boolean belongs → malformed at its path", () => {
      expect(reject(start({ capabilities: { uiResources: { viewMessageTurns: { text: {} } } } }))).toEqual({
        code: "malformed",
        path: ["capabilities", "uiResources", "viewMessageTurns"],
      });
      expect(reject(start({ capabilities: { uiResources: { viewMessageTurns: "true" } } }))).toEqual({
        code: "malformed",
        path: ["capabilities", "uiResources", "viewMessageTurns"],
      });
    });

    it("round-trips beside htmlResources and an unknown sibling, all intact", () => {
      const raw = start({ capabilities: { uiResources: { htmlResources: true, viewMessageTurns: true, zzFuture: 1 } } });
      const r = checkAgInput(structuredClone(raw));
      expect(r.ok).toBe(true);
      if (r.ok) expect(isDeepStrictEqual(r.input, raw)).toBe(true);
      const off = start({ capabilities: { uiResources: { viewMessageTurns: false } } });
      const r2 = checkAgInput(structuredClone(off));
      expect(r2.ok && isDeepStrictEqual(r2.input, off)).toBe(true);
    });
  });

  describe("input classes (§10 item 29 inputs b11-b17)", () => {
    it("protocol is judged FIRST: a protocol other than agjson is malformed at [protocol], before version and before kind (b11)", () => {
      expect(reject({ ...ENV, protocol: "foo", kind: "start", messages: [] })).toEqual({ code: "malformed", path: ["protocol"] });
      expect(reject({ ...ENV, protocol: "foo", kind: "zz" })).toEqual({ code: "malformed", path: ["protocol"] });
      // not AgJSON 2.x: not AgJSON at all
      expect(reject({ ...ENV, protocol: "foo", version: "2.0.0", kind: "start", messages: [] })).toEqual({ code: "malformed", path: ["protocol"] });
      const { protocol: _p, ...noProtocol } = ENV;
      expect(reject({ ...noProtocol, kind: "start", messages: [] })).toEqual({ code: "malformed", path: ["protocol"] });
    });

    it("then version: another major is major-mismatch (b12); a missing or non-semver version is malformed at [version]", () => {
      expect(reject({ ...ENV, version: "2.0.0", kind: "start", messages: [] })).toEqual({ code: "major-mismatch", path: ["version"] });
      const { version: _v, ...noVersion } = ENV;
      expect(reject({ ...noVersion, kind: "start", messages: [] })).toEqual({ code: "malformed", path: ["version"] });
      expect(reject({ ...ENV, version: 1, kind: "start", messages: [] })).toEqual({ code: "malformed", path: ["version"] });
    });

    it("envelope members are checked whatever the kind, and malformed beats unknown-value (b13)", () => {
      expect(reject({ ...ENV, threadId: 5, kind: "zz" })).toEqual({ code: "malformed", path: ["threadId"] });
      expect(reject({ ...ENV, capabilities: { hitl: { grantModes: {} } }, kind: "zz" })).toEqual({ code: "malformed", path: ["capabilities", "hitl", "grantModes"] });
    });

    it("a member only an undefined kind would select is not checked (b14)", () => {
      expect(reject({ ...ENV, kind: "zz", messages: 5 })).toEqual({ code: "unknown-value", path: ["kind"] });
    });

    it("malformed beats unknown-value in either array order; members of an undefined-type block are not checked (b15)", () => {
      const msg = (content: unknown[]) => start({ messages: [{ id: "m", role: "user", content }] });
      expect(reject(msg([{ type: "zz", text: 5 }, { type: "text" }]))).toEqual({ code: "malformed", path: ["messages", 0, "content", 1, "text"] });
      expect(reject(msg([{ type: "text" }, { type: "zz", text: 5 }]))).toEqual({ code: "malformed", path: ["messages", 0, "content", 0, "text"] });
      // the same through a plain union (run.system: string | AgBlock[]): the array branch is the one that fits
      expect(reject(start({ run: { system: [{ type: "zz", text: 5 }, { type: "text" }] } }))).toEqual({ code: "malformed", path: ["run", "system", 1, "text"] });
      // with only unknown-value problems the class stays unknown-value
      expect(reject(msg([{ type: "zz", text: 5 }]))).toEqual({ code: "unknown-value", path: ["messages", 0, "content", 0, "type"] });
    });

    it("a frozen closed set is still unknown-value (b16), and a malformed member of a defined surface interaction is malformed at its own path (b17)", () => {
      expect(reject(start({ messages: [{ id: "m", role: "zz", content: [] }] }))).toEqual({ code: "unknown-value", path: ["messages", 0, "role"] });
      const r = checkAgInput({ ...ENV, kind: "resume", uiActions: [{ surface: "mcp-app", surfaceId: "s", method: "ui/open-link", params: { url: 5 } }] });
      expect(!r.ok && r.code).toBe("malformed");
      expect(!r.ok && isDeepStrictEqual(r.path.slice(0, 3), ["uiActions", 0, "params"])).toBe(true);
    });

    it("an unknown field is tolerated: a valid input carrying unknown fields at every depth is accepted with them intact", () => {
      const withUnknown = { ...start({ messages: [{ id: "m", role: "user", content: [{ type: "text", text: "a", zzBlock: 1 }], zzMsg: true }] }), zzTop: { any: "thing" } };
      const r = checkAgInput(structuredClone(withUnknown));
      expect(r.ok).toBe(true);
      expect(r.ok && isDeepStrictEqual(r.input, withUnknown)).toBe(true);
    });

    it("a non-object input is malformed at [] before anything else", () => {
      for (const x of [null, "start", [ENV], 7, true]) expect(reject(x)).toEqual({ code: "malformed", path: [] });
    });
  });
});

describe("checkAgInput — the producer-side errorText rule and the A2UI action's actionId", () => {
  const results = (r: Record<string, unknown>) => ({ ...ENV, kind: "tool-result", results: [{ toolCallId: "c1", content: [{ type: "text", text: "fine" }], ...r }] });

  for (const outcome of ["ok", "denied"] as const) {
    it(`accepts a results[] entry with outcome ${outcome} that carries errorText, errorText kept`, () => {
      const r = checkAgInput(results({ outcome, errorText: "x" }));
      expect(r.ok).toBe(true);
      expect(r.ok ? (r.input as unknown as { results: Array<Record<string, unknown>> }).results[0] : undefined).toMatchObject({ outcome, errorText: "x" });
    });
  }

  const action = (a: Record<string, unknown>) => ({ ...ENV, kind: "resume", uiActions: [{ surfaceId: "s1", surface: "a2ui", a2uiMessage: "action", name: "submit", sourceComponentId: "c", timestamp: "t", context: {}, ...a }] });

  it("rejects an A2UI action with wantResponse true and no actionId as malformed at actionId", () => {
    expect(reject(action({ wantResponse: true }))).toEqual({ code: "malformed", path: ["uiActions", 0, "actionId"] });
  });

  it("accepts an A2UI action with wantResponse true and an actionId", () => {
    expect(checkAgInput(action({ wantResponse: true, actionId: "a1" })).ok).toBe(true);
  });

  it("accepts an A2UI action with wantResponse false or absent and no actionId", () => {
    expect(checkAgInput(action({ wantResponse: false })).ok).toBe(true);
    expect(checkAgInput(action({})).ok).toBe(true);
  });
});

/** Every own `__proto__` and every non-ordinary prototype, by path. */
function protoOffenders(v: unknown, path = "$"): string[] {
  if (v === null || typeof v !== "object") return [];
  const out: string[] = [];
  if (Object.getPrototypeOf(v) !== (Array.isArray(v) ? Array.prototype : Object.prototype)) out.push(`${path} prototype`);
  if (Object.hasOwn(v, "__proto__")) out.push(`${path}.__proto__`);
  for (const k of Object.keys(v)) out.push(...protoOffenders((v as Record<string, unknown>)[k], `${path}.${k}`));
  return out;
}

/** The same value with every object rebuilt on a null prototype (members defined, never assigned). */
function nullPrototyped(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(nullPrototyped);
  if (v === null || typeof v !== "object") return v;
  const out = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(v)) {
    Object.defineProperty(out, k, { value: nullPrototyped((v as Record<string, unknown>)[k]), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

describe("checkAgInput — a null-prototype input is still accepted (§13.7 decode)", () => {
  const text = `{"protocol":"agjson","version":"${AGJSON_VERSION}","threadId":"th","turnId":"t","kind":"start","messages":[{"id":"m","role":"user","content":[{"type":"text","text":"a"}]}],"state":{"k":{"v":1}}}`;

  it("a null-prototype input is accepted, equal to the ordinary one, with ordinary objects", () => {
    const plain = checkAgInput(JSON.parse(text));
    const bare = checkAgInput(nullPrototyped(JSON.parse(text)));
    expect(plain.ok).toBe(true);
    expect(bare.ok).toBe(true);
    if (!plain.ok || !bare.ok) return;
    expect(bare.input).toEqual(plain.input);
    expect(protoOffenders(bare.input)).toEqual([]);
  });

  it("a member planted at depth is dropped; the bare parse holds it (negative control)", () => {
    const planted = JSON.parse(text.replace('"v":1', '"v":1,"__proto__":{"p":1}'));
    expect(protoOffenders(planted)).toEqual(["$.state.k.__proto__"]);
    const r = checkAgInput(planted);
    expect(r.ok).toBe(true);
    if (r.ok) expect(protoOffenders(r.input)).toEqual([]);
  });
});

/** `target`, but every read from the given one on throws, as an object that breaks while it is read does. */
function breaksAtRead(target: object, reads: number): object {
  let left = reads;
  const read = <A extends unknown[], R>(f: (...args: A) => R) => (...args: A): R => {
    if (left-- <= 0) throw new Error("unreadable");
    return f(...args);
  };
  return new Proxy(target, {
    get: read(Reflect.get),
    has: read(Reflect.has),
    ownKeys: read(Reflect.ownKeys),
    getOwnPropertyDescriptor: read(Reflect.getOwnPropertyDescriptor),
    getPrototypeOf: read(Reflect.getPrototypeOf),
  });
}

function revoked(target: object): object {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe("checkAgInput never throws, whatever it is given", () => {
  const input = { protocol: "agjson", version: EARLIER, threadId: "th", turnId: "t", kind: "start", messages: [{ id: "m", role: "user", content: [{ type: "text", text: "a" }] }] };

  it("an input that can't be read is malformed", () => {
    for (const v of [revoked({}), revoked([]), breaksAtRead(input, 0)]) expect(checkAgInput(v)).toMatchObject({ ok: false, code: "malformed", path: [] });
  });

  it("an input that breaks at any later read is accepted whole or rejected", () => {
    const seen = new Set<boolean>();
    for (let reads = 0; reads < 400; reads++) {
      const r = checkAgInput(breaksAtRead(input, reads));
      seen.add(r.ok);
      if (r.ok) expect(r.input).toEqual(input);
    }
    expect([...seen].sort()).toEqual([false, true]);
  });
});

describe("an input of this revision", () => {
  const NOW = { ...ENV, version: AGJSON_VERSION };
  const text = { id: "m", role: "user", content: [{ type: "text", text: "x" }] };
  const answer = { askId: "a", status: "resolved" };
  const result = { toolCallId: "c", content: [] };
  const verdict = (raw: object, known: string[] = []): string => {
    const r = check({ ...NOW, ...raw }, { implements: known });
    return r.ok ? "ok" : `${r.code} ${r.path.join(".")}${r.entries ? ` [${r.entries}]` : ""}`;
  };
  it.each<[string, object]>([
    ["ok", { kind: "start", messages: [text] }],
    ["ok", { kind: "start", inputId: "A-1_b.c", messages: [text], run: { model: "m" } }],
    ["ok", { kind: "send", inputId: "i", messages: [text] }],
    ["ok", { kind: "send", inputId: "i", forInputId: "h", answers: [answer], results: [result], messages: [text] }],
    ["ok", { kind: "stop", inputId: "i", target: { type: "inputs", inputIds: ["a", "b"] } }],
    ["ok", { kind: "stop", inputId: "i", target: { type: "thread" } }],
    ["ok", { kind: "interject", inputId: "i", intoInputId: "h", messages: [text] }],
    ["malformed ", { kind: "send", inputId: "i" }],
    ["malformed forInputId", { kind: "send", inputId: "i", answers: [answer] }],
    ["malformed forInputId", { kind: "send", inputId: "i", results: [result], messages: [text] }],
    ["malformed inputId", { kind: "send", messages: [text] }],
    ["malformed inputId", { kind: "start", inputId: "", messages: [] }],
    ["malformed inputId", { kind: "start", inputId: "a b", messages: [] }],
    ["malformed inputId", { kind: "start", inputId: "a\n", messages: [] }],
    ["malformed inputId", { kind: "start", inputId: "x".repeat(129), messages: [] }],
    ["malformed forInputId", { kind: "send", inputId: "i", forInputId: "é", answers: [answer] }],
    ["malformed target.inputIds", { kind: "stop", inputId: "i", target: { type: "inputs", inputIds: [] } }],
    ["malformed target.inputIds.1", { kind: "stop", inputId: "i", target: { type: "inputs", inputIds: ["a", "b/c"] } }],
    ["unknown-value target.type", { kind: "stop", inputId: "i", target: { type: "all" } }],
    ["malformed target", { kind: "stop", inputId: "i" }],
    ["malformed messages", { kind: "interject", inputId: "i", intoInputId: "h", messages: [] }],
    ["malformed intoInputId", { kind: "interject", inputId: "i", messages: [text] }],
    ["malformed threadId", { kind: "start", threadId: "", messages: [] }],
    ["unknown-value kind", { kind: "resume", answers: [answer] }],
    ["unknown-value kind", { kind: "tool-result", results: [result] }],
    ["unknown-value answers.0.status", { kind: "send", inputId: "i", forInputId: "h", answers: [{ askId: "a", status: "maybe" }] }],
  ])("%s: %j", (expected, raw) => {
    expect(verdict(raw)).toBe(expected);
  });
  it("comes back with every member, also one that nobody knows", () => {
    const raw = { ...NOW, kind: "send", inputId: "i", forInputId: "h", answers: [{ ...answer, later: 1 }], uiActions: [7] };
    expect(check(raw)).toEqual({ ok: true, input: raw });
  });
  it("a send with an empty list of messages and neither answers nor results is malformed there", () => {
    for (const more of [{}, { answers: [] }, { results: [] }, { answers: [], results: [] }]) expect(verdict({ kind: "send", inputId: "i", messages: [], ...more })).toBe("malformed messages");
    expect(verdict({ kind: "send", inputId: "i", forInputId: "h", messages: [], answers: [answer] })).toBe("ok");
    for (const list of ["answers", "results"]) {
      expect(verdict({ kind: "send", inputId: "i", [list]: [] })).toBe(`malformed ${list}`);
      expect(verdict({ kind: "send", inputId: "i", forInputId: "h", [list]: [] })).toBe("malformed forInputId");
    }
  });
  it("two answers to one question are malformed at the later one's askId", () => {
    const send = (...ids: string[]) => ({ kind: "send", inputId: "i", forInputId: "h", answers: ids.map((askId) => ({ askId, status: "resolved" })) });
    expect(verdict(send("a", "a"))).toBe("malformed answers.1.askId");
    expect(verdict(send("a", "b", "c", "b", "a"))).toBe("malformed answers.3.askId");
    expect(verdict(send("a", "b"))).toBe("ok");
  });
  it("the schema and the check agree", () => {
    for (const raw of [{ kind: "send", inputId: "i" }, { kind: "send", inputId: "i", answers: [answer] }, { kind: "send", inputId: "i", messages: [] }, { kind: "start", messages: [], require: [] }]) expect(AgInput.safeParse({ ...NOW, ...raw }).success, JSON.stringify(raw)).toBe(verdict(raw, ["x"]) === "ok");
  });

  describe("what the sender requires", () => {
    const send = { kind: "send", inputId: "i", messages: [text] };
    it("is judged in three steps: the list, what is not implemented, what is not there", () => {
      for (const require of [[], "answers", [""], ["a", "a"], [1], {}, null]) expect(verdict({ ...send, require })).toBe("malformed require");
      expect(verdict({ ...send, require: ["messages", "answers", "ext.acme.x"] }, ["messages"])).toBe("not-implemented require [answers,ext.acme.x]");
      expect(verdict({ ...send, require: ["messages", "answers"] }, ["messages", "answers"])).toBe("malformed require.1");
      expect(verdict({ ...send, require: ["messages", "ext.acme.x"] }, ["messages", "ext.acme.x"])).toBe("ok");
    });
    it("a receiver that says nothing of itself implements nothing", () => {
      expect(check({ ...NOW, ...send, require: ["messages"] })).toEqual({ ok: false, code: "not-implemented", path: ["require"], entries: ["messages"] });
    });
    it("comes before the rest of the input, and after the version", () => {
      expect(verdict({ kind: "zz", require: ["later"] })).toBe("not-implemented require [later]");
      expect(verdict({ kind: "zz", version: "2.0.0", require: ["later"] })).toBe("major-mismatch version");
    });
  });

  it("an earlier revision is served only by its exact name, and by its own rules", () => {
    const old = { ...ENV, kind: "resume", threadId: "", answers: [answer], require: ["later"] };
    expect(check(old, { serves: [EARLIER] })).toEqual({ ok: true, input: old, revision: EARLIER });
    expect(check(old)).toMatchObject({ ok: false, code: "not-implemented" });
    for (const version of ["1.0.0-rc.7", "1.0.0", "constructor"]) expect(check({ ...old, version, require: undefined }, { serves: [EARLIER, "1.0.0", "constructor"] })).toMatchObject({ ok: false });
    expect(check({ ...ENV, kind: "send", inputId: "i", messages: [text] }, { serves: [EARLIER] })).toMatchObject({ code: "unknown-value", path: ["kind"] });
    const action: JsonValue = { surface: "a2ui", surfaceId: "s", a2uiMessage: "action", name: "n", sourceComponentId: "c", timestamp: "t", context: {}, wantResponse: true };
    const ui = { ...ENV, kind: "resume", uiActions: [action] };
    expect(check({ ...ui, version: "1.0.0-draft.8" }, { serves: ["1.0.0-draft.8"] }).ok).toBe(true);
    expect(check(ui, { serves: [EARLIER] })).toMatchObject({ ok: false, path: ["uiActions", 0, "actionId"] });
  });
});

describe("an input of the revision before this one", () => {
  const before = { protocol: "agjson", version: "1.0.0-rc.9", turnId: "t2" };
  const says = [{ id: "m1", role: "user", content: [{ type: "text", text: "Hi" }] }];
  const serves = ["1.0.0-rc.9"];
  // An app with its older client has to be served until everybody has the new one.
  it.each<[string, object, object]>([
    ["a start with an empty `threadId`", { ...before, threadId: "", kind: "start", messages: says }, { code: "malformed", path: ["threadId"] }],
    ["a resume with answers", { ...before, threadId: "t", kind: "resume", answers: [{ askId: "q", status: "resolved" }] }, { code: "unknown-value", path: ["kind"] }],
    ["a tool's result", { ...before, threadId: "t", kind: "tool-result", results: [{ toolCallId: "c", content: [] }] }, { code: "unknown-value", path: ["kind"] }],
  ])("%s is taken where the app serves it, and refused where it doesn't", (_name, body, refusal) => {
    expect(check(body, { serves })).toMatchObject({ ok: true, revision: "1.0.0-rc.9" });
    expect(check(body)).toMatchObject({ ok: false, ...refusal });
  });
  it("a plain start is taken either way, and as its own revision where the app serves that", () => {
    const body = { ...before, threadId: "t", kind: "start", messages: says };
    expect(check(body)).toMatchObject({ ok: true });
    expect(check(body)).not.toHaveProperty("revision");
    expect(check(body, { serves })).toMatchObject({ ok: true, revision: "1.0.0-rc.9" });
  });
});
