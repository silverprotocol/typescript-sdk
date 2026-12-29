// Contract cases for the form of an input: what the check says of an input from the input alone, and of a receipt.
// Every case has controls: a check with one fault, on which at least one of the case's vectors has to come out wrong.
import * as claude from "@silverprotocol/claude-agent-sdk";
import { AGJSON_VERSION, AgInputReceipt, checkAgInput, type AgInputCheckOptions, EARLIER_INPUTS, Reducer, ingestAgEvents, type JsonValue } from "@silverprotocol/core";
import * as adk from "@silverprotocol/google-adk";
import * as openai from "@silverprotocol/openai-agents";
import * as pi from "@silverprotocol/pi";
import * as vercel from "@silverprotocol/vercel-ai";
import { describe, expect, it } from "vitest";
import { canonical } from "./input-host/check.js";

type Raw = Record<string, unknown>;
type Options = AgInputCheckOptions & { serves?: readonly string[] };
type Said = "ok" | { code: string; path: (string | number)[]; entries?: string[] };
type Check = (raw: unknown, options?: Options) => Said;

const VERSION = AGJSON_VERSION;
const text = { id: "m1", role: "user", content: [{ type: "text", text: "Hi." }] };
const yes = (askId: string): Raw => ({ askId, status: "resolved" });
const base = { protocol: "agjson", version: VERSION, threadId: "t", turnId: "u" };
const send = (more: Raw = {}): Raw => ({ ...base, kind: "send", inputId: "x", ...more });
const start = (more: Raw = {}): Raw => ({ ...base, kind: "start", messages: [text], ...more });
const stop = (target?: unknown): Raw => ({ ...base, kind: "stop", inputId: "x", ...(target === undefined ? {} : { target }) });
const interject = (more: Raw = {}): Raw => ({ ...base, kind: "interject", inputId: "x", intoInputId: "r", messages: [text], ...more });
const without = (raw: Raw, member: string): Raw => Object.fromEntries(Object.entries(raw).filter(([name]) => name !== member));
const no = (code: string, path: (string | number)[], entries?: string[]): Said => ({ code, path, ...(entries === undefined ? {} : { entries }) });

const check: Check = (raw, options = {}) => {
  const got = checkAgInput(raw, options as AgInputCheckOptions & { serves: readonly string[] });
  if (!got.ok) return no(got.code, got.path, got.entries);
  // What is taken comes back whole, with every member that the check does not know.
  expect(got.input).toEqual(raw);
  return "ok";
};

interface Case {
  name: string;
  vectors: [unknown, Said, Options?][];
  controls: [string, Check][];
}
const takes = (test: (raw: Raw) => boolean): Check => (raw, options) => (test(raw as Raw) ? "ok" : check(raw, options));
const KNOWN = { implements: ["messages", "answers"] };
/** A check with another order: whatever `require` says comes after the rest. */
const requireLast: Check = (raw, options) => {
  const rest = check(without(raw as Raw, "require"), options);
  return rest === "ok" ? check(raw, options) : rest;
};
const listOf = (raw: unknown): string[] => ((raw as Raw)["require"] as string[] | undefined) ?? [];

const CASES: Case[] = [
  {
    name: "a send carries messages, answers or results, and names the input that answers and results are for",
    vectors: [
      [send({ messages: [text] }), "ok"],
      [send({ forInputId: "r", answers: [yes("a")] }), "ok"],
      [send({ forInputId: "r", results: [{ toolCallId: "c", content: [] }] }), "ok"],
      [send({ forInputId: "r", messages: [text], answers: [yes("a")], results: [{ toolCallId: "c", content: [] }] }), "ok"],
      [send(), no("malformed", [])],
      [send({ answers: [yes("a")] }), no("malformed", ["forInputId"])],
      [send({ results: [{ toolCallId: "c", content: [] }] }), no("malformed", ["forInputId"])],
    ],
    controls: [
      ["does not know the kind", (raw, options) => ((raw as Raw)["kind"] === "send" ? no("unknown-value", ["kind"]) : check(raw, options))],
      ["takes a send with nothing in it", takes((raw) => raw["messages"] === undefined && raw["answers"] === undefined && raw["results"] === undefined)],
      ["does not miss the input that answers are for", takes((raw) => raw["forInputId"] === undefined)],
    ],
  },
  {
    name: "a message list with nothing in it is no message",
    vectors: [
      [send({ messages: [] }), no("malformed", ["messages"])],
      [send({ messages: [], forInputId: "r", answers: [] }), no("malformed", ["forInputId"])],
      [send({ messages: [], results: [] }), no("malformed", ["messages"])],
      [send({ messages: [], forInputId: "r", answers: [yes("a")] }), "ok"],
    ],
    controls: [
      ["takes the empty list", takes((raw) => Array.isArray(raw["messages"]) && raw["messages"].length === 0)],
      ["takes it beside another empty list", takes((raw) => Array.isArray(raw["answers"]) && raw["answers"].length === 0)],
      ["refuses it also beside an answer", (raw, options) => (((raw as Raw)["messages"] as unknown[] | undefined)?.length === 0 ? no("malformed", ["messages"]) : check(raw, options))],
    ],
  },
  {
    name: "a list of answers or results with nothing in it carries nothing, and an id of an input stands beside one that does",
    vectors: [
      [send({ answers: [] }), no("malformed", ["answers"])],
      [send({ answers: [], results: [] }), no("malformed", ["answers"])],
      [send({ forInputId: "r" }), no("malformed", ["forInputId"])],
      [send({ forInputId: "r", messages: [text] }), no("malformed", ["forInputId"])],
      [send({ forInputId: "r", answers: [] }), no("malformed", ["forInputId"])],
      [send({ messages: [text], answers: [] }), "ok"],
      [send({ messages: [text], answers: [], require: ["answers"] }), no("malformed", ["require", 0]), KNOWN],
    ],
    controls: [
      ["takes an empty list for an answer", takes((raw) => Array.isArray(raw["answers"]) && raw["answers"].length === 0)],
      ["wants an id beside every list", (raw, options) => (Array.isArray((raw as Raw)["answers"]) && !("forInputId" in (raw as Raw)) ? no("malformed", ["forInputId"]) : check(raw, options))],
    ],
  },
  {
    name: "what an input requires: the list's form, then every name that is not implemented, then a member that is not there",
    vectors: [
      [send({ messages: [text], require: ["messages", "zz-a", "zz-b"] }), no("not-implemented", ["require"], ["zz-a", "zz-b"]), KNOWN],
      [send({ messages: [text], zzNew: 1 }), "ok", KNOWN],
      [send({ messages: [text], require: [] }), no("malformed", ["require"]), KNOWN],
      [send({ messages: [text], require: ["messages", "messages"] }), no("malformed", ["require"]), KNOWN],
      [send({ messages: [text], require: ["zz", "zz"] }), no("malformed", ["require"]), KNOWN],
      [send({ messages: [text], require: ["answers"] }), no("malformed", ["require", 0]), KNOWN],
      [send({ messages: [text], require: ["zz-a", "answers"] }), no("not-implemented", ["require"], ["zz-a"]), KNOWN],
      [send({ messages: [text], require: ["answers", "zz-a"] }), no("not-implemented", ["require"], ["zz-a"]), KNOWN],
      [send({ messages: [text], require: ["uiActions"] }), no("not-implemented", ["require"], ["uiActions"]), KNOWN],
    ],
    controls: [
      ["treats the list as a member it does not know", (raw, options) => check(without(raw as Raw, "require"), options)],
      ["names the first one only", (raw, options) => { const got = check(raw, options); return got !== "ok" && got.entries !== undefined ? no(got.code, got.path, got.entries.slice(0, 1)) : got; }],
      ["refuses every member it does not know", (raw, options) => ("zzNew" in (raw as Raw) ? no("malformed", ["zzNew"]) : check(raw, options))],
      ["looks for the members first", (raw, options) => { const absent = listOf(raw).findIndex((name) => !(name in (raw as Raw))); return absent >= 0 ? no("malformed", ["require", absent]) : check(raw, options); }],
      ["does not look at the list's form", (raw, options) => { const names = listOf(raw).filter((name) => !KNOWN.implements.includes(name)); return names.length > 0 ? no("not-implemented", ["require"], names) : check(raw, options); }],
      ["counts a member that is not there as not implemented", (raw, options) => { const names = listOf(raw).filter((name) => !(name in (raw as Raw))); return names.length > 0 ? no("not-implemented", ["require"], names) : check(raw, options); }],
    ],
  },
  {
    name: "what an input requires is judged before its kind",
    vectors: [
      [{ ...send({ require: ["zz-a"] }), kind: "zz" }, no("not-implemented", ["require"], ["zz-a"]), KNOWN],
      [{ ...send(), kind: "zz" }, no("unknown-value", ["kind"]), KNOWN],
      [{ ...send({ require: ["answers"], answers: [yes("a")] }), kind: "resume" }, no("unknown-value", ["kind"]), KNOWN],
    ],
    controls: [["judges it last", requireLast]],
  },
  {
    name: "a kind of an earlier revision is unknown in this one, and an unknown kind hides no fault of the envelope",
    vectors: [
      [{ ...base, kind: "resume", answers: [yes("a")] }, no("unknown-value", ["kind"])],
      [{ ...base, kind: "tool-result", results: [] }, no("unknown-value", ["kind"])],
      [{ ...base, kind: "zz" }, no("unknown-value", ["kind"])],
      [without({ ...base, kind: "zz" }, "threadId"), no("malformed", ["threadId"])],
    ],
    controls: [
      ["still takes the earlier kinds", takes((raw) => raw["kind"] === "resume" || raw["kind"] === "tool-result")],
      ["looks at the kind before the envelope", (raw, options) => (["start", "send", "stop", "interject"].includes(String((raw as Raw)["kind"])) ? check(raw, options) : no("unknown-value", ["kind"]))],
      ["reads an unknown kind as another one", takes((raw) => raw["kind"] === "zz" && "threadId" in raw)],
    ],
  },
  {
    name: "an empty conversation id is refused",
    vectors: [
      [send({ messages: [text], threadId: "" }), no("malformed", ["threadId"])],
      [start({ threadId: "" }), no("malformed", ["threadId"])],
    ],
    controls: [["takes any string", takes((raw) => raw["threadId"] === "")]],
  },
  {
    name: "the form of an input's id",
    vectors: [
      ...["3f2b8c1e-9d47-4c1a-8a55-0f6f1f4f2c11", "x".repeat(128)].flatMap((id): Case["vectors"] => [
        [send({ messages: [text], inputId: id }), "ok"],
        [send({ inputId: "x", forInputId: id, answers: [yes("a")] }), "ok"],
        [interject({ intoInputId: id }), "ok"],
        [stop({ type: "inputs", inputIds: ["a", id] }), "ok"],
      ]),
      ...["x".repeat(129), "", "a#b", "a b", "*"].flatMap((id): Case["vectors"] => [
        [send({ messages: [text], inputId: id }), no("malformed", ["inputId"])],
        [send({ forInputId: id, answers: [yes("a")] }), no("malformed", ["forInputId"])],
        [interject({ intoInputId: id }), no("malformed", ["intoInputId"])],
        [stop({ type: "inputs", inputIds: ["a", id] }), no("malformed", ["target", "inputIds", 1])],
      ]),
      [start(), "ok"],
      [start({ inputId: "x" }), "ok"],
      [without(send({ messages: [text] }), "inputId"), no("malformed", ["inputId"])],
    ],
    controls: [
      ["takes any string", (raw, options) => { const got = check(raw, options); return got !== "ok" && /nputId/.test(got.path.join()) && "inputId" in (raw as Raw) ? "ok" : got; }],
      ["wants an id on every start", (raw, options) => ("inputId" in (raw as Raw) ? check(raw, options) : no("malformed", ["inputId"]))],
    ],
  },
  {
    name: "a stop and a message into a run",
    vectors: [
      [{ ...stop({ type: "inputs", inputIds: ["a"] }), zzNew: 1 }, "ok"],
      [{ ...stop({ type: "thread" }), zzNew: 1 }, "ok"],
      [interject({ zzNew: 1 }), "ok"],
      [stop({ type: "zz" }), no("unknown-value", ["target", "type"])],
      [stop(), no("malformed", ["target"])],
      [stop({}), no("malformed", ["target", "type"])],
      [stop({ type: 1 }), no("malformed", ["target", "type"])],
      [without(interject(), "intoInputId"), no("malformed", ["intoInputId"])],
      [stop({ type: "inputs", inputIds: [] }), no("malformed", ["target", "inputIds"])],
      [interject({ messages: [] }), no("malformed", ["messages"])],
    ],
    controls: [
      ["reads an unknown target as a wrong one", (raw, options) => { const got = check(raw, options); return got !== "ok" && got.path.join() === "target,type" ? no("malformed", got.path) : got; }],
      ["has no rule for a list's length", (raw, options) => { const got = check(raw, options); return got !== "ok" && ["target,inputIds", "messages"].includes(got.path.join()) ? "ok" : got; }],
      ["does not know the two kinds", (raw, options) => (["stop", "interject"].includes(String((raw as Raw)["kind"])) ? no("unknown-value", ["kind"]) : check(raw, options))],
    ],
  },
  {
    name: "the answers of an input name different questions",
    vectors: [
      [send({ forInputId: "r", answers: [yes("a"), { askId: "a", status: "declined" }] }), no("malformed", ["answers", 1, "askId"])],
      [send({ forInputId: "r", answers: [yes("a"), { ...yes("b"), ordinal: 1 }] }), "ok"],
    ],
    controls: [
      ["takes two answers to one question", takes((raw) => Array.isArray(raw["answers"]))],
      ["names no place", (raw, options) => { const ids = (((raw as Raw)["answers"] as Raw[] | undefined) ?? []).map((one) => one["askId"]); return new Set(ids).size < ids.length ? no("malformed", []) : check(raw, options); }],
    ],
  },
  {
    name: "an earlier revision that the receiver serves is judged by its own text, and no other one is",
    vectors: [
      ...[
        { ...base, kind: "resume", answers: [yes("a")] },
        { ...base, kind: "resume" },
        { ...base, kind: "tool-result", results: [{ toolCallId: "c", content: [] }] },
        { ...base, kind: "resume", answers: [yes("a")], require: ["zz"] },
        { ...base, kind: "resume", answers: [yes("a")], threadId: "" },
      ].map((raw): [unknown, Said, Options] => [{ ...raw, version: "1.0.0-rc.8" }, "ok", { serves: ["1.0.0-rc.8"] }]),
      [{ ...base, kind: "resume", answers: [yes("a")], version: "1.0.0-rc.8" }, no("unknown-value", ["kind"]), { serves: [] }],
      [{ ...base, kind: "resume", answers: [yes("a")], version: "1.0.0-rc.7" }, no("unknown-value", ["kind"]), { serves: ["1.0.0-rc.8"] }],
      [send({ messages: [text], version: "1.0.0-rc.8" }), no("unknown-value", ["kind"]), { serves: ["1.0.0-rc.8"] }],
    ],
    controls: [
      ["serves nothing", (raw) => check(raw)],
      ["serves everything that is not newer than a listed one", (raw, options) => check((raw as Raw)["version"] === "1.0.0-rc.7" ? { ...(raw as Raw), version: "1.0.0-rc.8" } : raw, options)],
      ["reads what it requires on every version", (raw, options) => (listOf(raw).length > 0 ? no("not-implemented", ["require"], listOf(raw)) : check(raw, options))],
      ["falls back to its own text", (raw, options) => { const got = check(raw, options); return got === "ok" ? got : check({ ...(raw as Raw), version: VERSION }); }],
      ["turns the earlier kinds into a send", (raw) => check({ ...without(without(raw as Raw, "answers"), "results"), kind: "send", inputId: "x", version: VERSION })],
    ],
  },
];

describe("the form of an input", () => {
  for (const { name, vectors, controls } of CASES) {
    it(name, () => {
      for (const [raw, wanted, options] of vectors) expect([raw, check(raw, options)]).toEqual([raw, wanted]);
    });
    for (const [fault, broken] of controls) {
      it(`${name} | finds a check that ${fault}`, () => {
        const wrong = vectors.filter(([raw, wanted, options]) => {
          try {
            return JSON.stringify(broken(raw, options)) !== JSON.stringify(wanted);
          } catch {
            return true;
          }
        });
        expect(wrong.length).toBeGreaterThan(0);
      });
    }
  }

  it("whatever a package can still write for, the check can serve", () => {
    const missing = (able: Record<string, readonly string[]>) => Object.entries(able).flatMap(([name, revisions]) => revisions.filter((one) => one !== AGJSON_VERSION && !Object.hasOwn(EARLIER_INPUTS, one)).map((one) => `${name} ${one}`));
    const able = { claude: claude.ACCEPTED_REVISIONS, openai: openai.ACCEPTED_REVISIONS, adk: adk.ACCEPTED_REVISIONS, vercel: vercel.ACCEPTED_REVISIONS, pi: pi.ACCEPTED_REVISIONS };
    expect(missing(able)).toEqual([]);
    expect(missing({ ...able, pi: [...able.pi, "1.0.0-draft.7"] })).toEqual(["pi 1.0.0-draft.7"]);
  });
});

describe("an id on an event", () => {
  it("is not judged by the form of an input's id: the turn folds, and keeps it", () => {
    const events = [{ type: "turn.start", seq: 0, turnId: "t1", threadId: "t", inputIds: ["a#b"] }] as unknown as JsonValue[];
    const reader = new Reducer();
    for (const event of ingestAgEvents(events)) reader.push(event);
    expect([reader.needsResync, reader.result().turns.map((turn) => turn.inputIds)]).toEqual([false, [["a#b"]]]);
  });
});

describe("a receipt", () => {
  const of = (rejection: Raw): boolean => AgInputReceipt.safeParse({ inputId: "x", status: "rejected", rejection }).success;
  it("names a path where the class rests on the input, and none where it rests on the record", () => {
    for (const code of ["not-open", "id-reused", "not-now"]) expect([code, of({ class: code })]).toEqual([code, true]);
    for (const code of ["malformed", "unknown-value", "major-mismatch", "not-implemented"]) {
      expect([code, of({ class: code }), of({ class: code, path: ["kind"] })]).toEqual([code, false, true]);
    }
  });
});

describe("two deliveries with one id", () => {
  const image = (source: Raw): Raw => ({ ...text, content: [{ type: "image", source }] });
  const X = start({ inputId: "x", state: { a: 1 }, run: { model: "big" }, metadata: { "app/try": 1 }, messages: [{ ...text, metadata: { "app/k": 1 } }] });
  const reversed = Object.fromEntries(Object.entries(X).reverse());
  const pairs: [string, Raw, Raw, boolean][] = [
    ["members in another order", X, reversed, true],
    ["the envelope's metadata", X, { ...X, metadata: { "app/try": 2 } }, true],
    ["a setting", X, { ...X, run: { model: "small" } }, false],
    ["the kind", start({ inputId: "x" }), send({ messages: [text] }), false],
    ["the state", X, { ...X, state: { a: 2 } }, false],
    ["what the client can do", X, { ...X, capabilities: { hitl: true } }, false],
    ["the turn id", X, { ...X, turnId: "u2" }, false],
    ["a member nobody defined", X, { ...X, zzNew: 1 }, false],
    ["one letter of an address", { ...X, messages: [image({ type: "url", url: "https://a.example/1" })] }, { ...X, messages: [image({ type: "url", url: "https://a.example/2" })] }, false],
    ["a message's own metadata", X, { ...X, messages: [{ ...text, metadata: { "app/k": 2 } }] }, false],
    ["the same bytes, written otherwise", { ...X, messages: [image({ type: "base64", data: "YQ==" })] }, { ...X, messages: [image({ type: "base64", data: "YR==" })] }, false],
  ];
  type Same = (one: Raw, other: Raw) => boolean;
  const same: Same = (one, other) => canonical(without(one, "metadata")) === canonical(without(other, "metadata"));
  const wrong = (compare: Same) => pairs.filter(([, one, other, wanted]) => compare(one, other) !== wanted).map(([name]) => name);
  it("are equal by every member but the envelope's metadata", () => expect(wrong(same)).toEqual([]));
  const bytes = (value: unknown): string => JSON.stringify(value, (name, one: unknown) => (name === "data" && typeof one === "string" ? Buffer.from(one, "base64").toString("hex") : one));
  it.each<[string, Same]>([
    ["compares a list of members", (one, other) => ["messages", "answers", "results"].every((name) => canonical(one[name]) === canonical(other[name]))],
    ["compares the metadata too", (one, other) => canonical(one) === canonical(other)],
    ["compares the bytes of a picture", (one, other) => same(JSON.parse(bytes(one)) as Raw, JSON.parse(bytes(other)) as Raw)],
    ["compares the text as it came", (one, other) => JSON.stringify(without(one, "metadata")) === JSON.stringify(without(other, "metadata"))],
  ])("finds a receiver that %s", (_, compare) => expect(wrong(compare)).not.toEqual([]));
});
