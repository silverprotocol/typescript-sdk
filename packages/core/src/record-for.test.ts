import { describe, expect, it } from "vitest";
import { AGJSON_VERSION, AgBlock, type AgMessage, AgRole, type JsonValue } from "./agjson.js";
import { type AgStoredMessage, type AgStoredWriter, isListedStoredWriter, readFor, readStoredAgMessagesFor, STORED_TARGET_REVISIONS, STORED_WRITERS, UnsupportedWriterError } from "./record-for.js";
import { UnsupportedRevisionError } from "./target-revision.js";
import { PACKAGE } from "./version.js";

type Json = Record<string, unknown>;
const target = "1.0.0-draft.8";
const OLD: AgStoredWriter = { name: "@silverprotocol/openai-agents", version: "0.12.7" };
const text = (words: string, more: Json = {}): Json => ({ type: "text", text: words, ...more });
const message = (content: unknown[], more: Json = {}): Json => ({ id: "m1", role: "assistant", content, ...more });
const stored = (one: unknown, writer: AgStoredWriter = PACKAGE): AgStoredMessage => ({ message: one, writer });

/** Puts each report's value back at its place, in the order reported. */
function rebuilt(value: AgMessage[], reports: { path: (string | number)[]; raw: JsonValue }[]): unknown {
  const root = structuredClone(value) as unknown[];
  for (const { path, raw } of reports) {
    let at = root as unknown as Record<string | number, unknown>;
    for (const key of path.slice(0, -1)) at = at[key] as Record<string | number, unknown>;
    (at as unknown as unknown[]).splice(path.at(-1) as number, 0, raw);
  }
  return root;
}

describe("readStoredAgMessagesFor: the target", () => {
  it("every listed revision reads an ordinary chat unchanged, without a report", () => {
    const chat = [message([text("a", { later: { x: 1 } })], { later: 1 }), message([{ type: "tool-result", toolCallId: "c", content: [text("b")] }], { id: "m2" })];
    for (const revision of STORED_TARGET_REVISIONS) expect(readStoredAgMessagesFor(chat.map((one) => stored(one)), { target: revision })).toEqual({ value: chat, reports: [], writerNotKnown: [] });
    expect(STORED_TARGET_REVISIONS).toContain(AGJSON_VERSION);
    expect(STORED_TARGET_REVISIONS).toContain(target);
  });
  it.each([undefined, null, "", "1.0.0", "1.0.0-draft.7", "latest", "__proto__", "constructor", 1])("%j is refused before anything is read", (asked) => {
    const records = [{ get message(): unknown { throw new Error("read"); }, writer: PACKAGE }];
    expect(() => readStoredAgMessagesFor(records, { target: asked as string })).toThrow(UnsupportedRevisionError);
  });
  it("no options at all are refused too", () => {
    expect(() => readStoredAgMessagesFor([], undefined as unknown as { target: string })).toThrow(UnsupportedRevisionError);
  });
});

describe("readStoredAgMessagesFor: the writer", () => {
  it.each<[string, unknown]>([
    ["none", undefined],
    ["null", null],
    ["a name alone", { name: PACKAGE.name }],
    ["a schema revision in words", "1.0.0-rc.9"],
    ["a package that is not ours", { name: "left-pad", version: "1.0.0-rc.9" }],
    ["one before the first", { name: OLD.name, version: "0.12.6" }],
    ["one after this package", { name: PACKAGE.name, version: "1.0.0-rc.9999" }],
    ["a later release", { name: PACKAGE.name, version: "2.0.0" }],
    ["pi before it existed", { name: "@silverprotocol/pi", version: "1.0.0-rc.18" }],
    ["a draft", { name: PACKAGE.name, version: "1.0.0-draft.8" }],
    ["a range", { name: PACKAGE.name, version: "0.12.x" }],
  ])("%s is refused, with its place", (_, writer) => {
    expect(isListedStoredWriter(writer)).toBe(false);
    for (const at of [0, 1, 2]) {
      const records = [0, 1, 2].map((i) => ({ message: message([]), writer: i === at ? writer : PACKAGE })) as AgStoredMessage[];
      expect(() => readStoredAgMessagesFor(records, { target })).toThrow(expect.objectContaining({ name: "UnsupportedWriterError", index: at }) as Error);
    }
  });
  it.each([["@silverprotocol/core", "0.12.7"], ["@silverprotocol/openai-agents", "0.12.26"], ["@silverprotocol/vercel-ai", "0.12.400"], ["@silverprotocol/google-adk", "1.0.0-rc.1"], ["@silverprotocol/claude-agent-sdk", PACKAGE.version], ["@silverprotocol/pi", "1.0.0-rc.19"]])("%s %s is listed", (name, version) => {
    expect(isListedStoredWriter({ name, version })).toBe(true);
    expect(readStoredAgMessagesFor([stored(message([]), { name, version })], { target }).writerNotKnown).toEqual([]);
  });
  it("the list names this package's own version", () => {
    expect(isListedStoredWriter(PACKAGE)).toBe(true);
    expect(STORED_WRITERS.filter(({ to }) => to === PACKAGE.version)).toHaveLength(6);
  });
  it("not known is accepted and listed, and it is no listed writer", () => {
    expect(isListedStoredWriter("not-known")).toBe(false);
    const read = readStoredAgMessagesFor([stored(message([text("a")])), stored(message([text("b")]), "not-known"), stored(null, "not-known")], { target });
    expect(read.writerNotKnown).toEqual([1, 2]);
    expect(read.value).toHaveLength(2);
  });
  it("a refusal says what to do and repeats no more than the beginning", () => {
    const e = new UnsupportedWriterError(3, "none");
    expect(e.message).toBe('Message 3 has no listed writer (none). Store PACKAGE beside each message. For one stored without it, pass the version that was running then, or "not-known".');
    expect(() => readStoredAgMessagesFor([stored(message([]), { name: "x".repeat(5000), version: "y".repeat(5000) })], { target })).toThrow(/^.{0,400}$/);
  });
});

describe("readStoredAgMessagesFor: what is left out", () => {
  const odd = { type: "hologram", beam: [1, { a: 2 }] };
  it("a block nobody knows, beside a known one with a field nobody knows", () => {
    const chat = [message([text("a", { later: 1 }), odd, text("b")]), message([odd, odd], { id: "m2" })];
    const read = readStoredAgMessagesFor(chat.map((one) => stored(one, OLD)), { target });
    expect(read.reports).toEqual([
      { path: [0, "content", 1], ignoredType: "hologram", raw: odd, reason: "not-in-schema" },
      { path: [1, "content", 0], ignoredType: "hologram", raw: odd, reason: "not-in-schema" },
      { path: [1, "content", 1], ignoredType: "hologram", raw: odd, reason: "not-in-schema" },
    ]);
    expect(read.value[0]).toEqual(message([text("a", { later: 1 }), text("b")]));
    expect(rebuilt(read.value, read.reports)).toEqual(chat);
  });
  it.each([null, 7, "text", {}, [], { id: 3, role: "assistant", content: [] }, { id: "m", role: "robot", content: [] }])("%j is no message: reported, never thrown", (value) => {
    const read = readStoredAgMessagesFor([stored(value), stored(message([]))], { target });
    expect(read).toEqual({ value: [message([])], reports: [{ path: [0], raw: value, reason: "not-in-schema" }], writerNotKnown: [] });
  });
  it("the result shares nothing with the stored messages", () => {
    const chat = [message([text("a", { _meta: { deep: { x: 1 } } }), odd])];
    const before = structuredClone(chat);
    const read = readStoredAgMessagesFor(chat.map((one) => stored(one)), { target });
    (read.value[0]!.content[0] as unknown as { _meta: { deep: Json } })._meta.deep["x"] = 2;
    (read.reports[0]!.raw as { beam: unknown[] }).beam.push(3);
    expect(chat).toEqual(before);
  });
});

describe("what the listed revisions know", () => {
  // A new type or role is unknown to every older revision: give each of them a rule in record-for.ts, then extend the
  // list here, and let the published readers of each revision read the result.
  const TYPES = ["text", "image", "audio", "file", "document", "resource", "resource-link", "code", "code-result", "reasoning", "compaction", "search-result", "tool-call", "tool-result", "data", "provider-raw"];
  const ROLES = ["user", "assistant", "system", "tool", "notice"];
  interface Lazy { _zod: { def: { getter(): { options: readonly { shape: { type: { values: Set<string> } } }[] } } } }
  it("is every block type and role that this schema has", () => {
    const union = (AgBlock as unknown as Lazy)._zod.def.getter();
    expect(union.options.flatMap(({ shape }) => [...shape.type.values]).sort()).toEqual([...TYPES].sort());
    expect([...AgRole.options].sort()).toEqual([...ROLES].sort());
  });
});

describe("the rules of a revision, tried with some that no listed revision has", () => {
  const link = { type: "resource-link", uri: "https://h.example/a", name: "a" };
  it("a role it lacks: the whole message is left out", () => {
    const chat = [message([text("a")]), message([text("n"), { type: "hologram" }], { id: "m2", role: "notice" }), message([], { id: "m3" })];
    const read = readFor(chat.map((one) => stored(one)), { roles: ["notice"] });
    expect(read.reports).toEqual([{ path: [1], ignoredType: "notice", raw: chat[1], reason: "not-in-schema" }]);
    expect(rebuilt(read.value, read.reports)).toEqual(chat);
  });
  it("a block type it lacks: left out also inside a tool result, and every report names the stored place", () => {
    const chat = [message([{ type: "hologram" }, link, text("a"), { type: "hologram" }, { type: "tool-result", toolCallId: "c", content: [{ type: "hologram" }, link, text("b"), link] }, link])];
    const read = readFor(chat.map((one) => stored(one)), { blocks: ["resource-link"] });
    expect(read.reports.map((one) => one.path.slice(1).join("."))).toEqual(["content.0", "content.1", "content.3", "content.4.content.0", "content.4.content.1", "content.4.content.3", "content.5"]);
    expect(read.value).toEqual([message([text("a"), { type: "tool-result", toolCallId: "c", content: [text("b")] }])]);
    expect(rebuilt(read.value, read.reports)).toEqual(chat);
  });
  it("a rule that needs the writer: only the message it touches is left out, and the report says why", () => {
    const rules = { needsWriter: (one: AgMessage) => one.id === "m2" };
    const chat = [message([]), message([text("b")], { id: "m2" }), message([], { id: "m3" })];
    const read = readFor(chat.map((one) => stored(one, "not-known")), rules);
    expect(read.reports).toEqual([{ path: [1], raw: chat[1], reason: "writer-not-known" }]);
    expect(read.value.map((one) => one.id)).toEqual(["m1", "m3"]);
    expect(readFor(chat.map((one) => stored(one)), rules).value).toHaveLength(3); // control: with its writer it is read
  });
});
