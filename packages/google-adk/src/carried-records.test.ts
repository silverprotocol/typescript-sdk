/**
 * The records of Google and ADK that go out whole: a member this version does not know
 * loses known forms of keys, wherever it stands. What Google
 * and ADK declare stays byte for byte, and so do what Gemini may need back and an app's data.
 */
import { AgEvent, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const WORD = "PLANTEDWORD";
const KEY = "AIzaSyD-MADEUP0123456789012345678901234";
/** A text that the rules for keys would change: in a declared member it has to stay. */
const TEXT = `token=${KEY}`;

const ev = (extra: Obj): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts: [{ text: "Hi." }] }, ...extra });
const part = (extra: Obj): Obj => ev({ content: { role: "model", parts: [extra] } });
const call = part({ functionCall: { id: "c", name: "f", args: {} } });
const spoken = { text: TEXT, finished: true, languageCode: "de", speakerLabel: "s", startOffset: "0s", endOffset: "1s", words: [{ word: TEXT, startOffset: "0s", endOffset: "1s" }] };

/** Each record with its declared members, the natives that hold it, and where a carry has it. */
const RECORDS: Array<[string, Obj, (record: Obj) => Obj[], string]> = [
  ["citationMetadata", { citations: [{ startIndex: 0, endIndex: 1, uri: `https://a.example/?${TEXT}`, title: TEXT, license: "l", publicationDate: { year: 2026 } }] }, (r) => [ev({ citationMetadata: r })], "citationMetadata"],
  ["nodeInfo", { path: "w@1/n@1", outputFor: ["w"], messageAsOutput: true }, (r) => [ev({ nodeInfo: r })], "nodeInfo"],
  ["widget", { id: "w", provider: "mcp", payload: { x: TEXT } }, (r) => [ev({ actions: { renderUiWidgets: [r] } })], "renderUiWidgets"],
  ["audioTranscription", spoken, (r) => [part({ inlineData: { data: "AA==", mimeType: "audio/wav" }, audioTranscription: r })], "audioTranscription"],
  ["videoMetadata", { startOffset: "0s", endOffset: "1s", fps: 1 }, (r) => [part({ text: "a", videoMetadata: r })], "videoMetadata"],
  ["speechMetadata", { speaker: "s", style: "s" }, (r) => [part({ text: "a", speechMetadata: r })], "speechMetadata"],
  ["mediaResolution", { level: "L", numTokens: 1 }, (r) => [part({ text: "a", mediaResolution: r })], "mediaResolution"],
  ["a result's extra parts", { inlineData: { data: "AA==", mimeType: "image/png", displayName: TEXT } }, (r) => [call, part({ functionResponse: { id: "c", name: "f", response: {}, parts: [r] } })], "parts"],
];
const UNKNOWN: Obj = { aFutureField: `${WORD} ${KEY}`, aFutureError: { message: `${WORD} ${KEY}` }, apiKey: "secret", deeper: { list: [`${WORD} ${KEY}`] } };

const run = (natives: Obj[]): AgEvent[] => {
  const n = createAdkNormalizer({ invokeId: "i" });
  const out = [...natives.flatMap((e) => n.push(structuredClone(e))), ...n.flush()];
  for (const e of out) expect(AgEvent.safeParse(e).success, e.type).toBe(true);
  return out;
};
const blocks = (out: AgEvent[]): string => JSON.stringify(out.filter((e) => e.type === "content.block"));
/** The value with the unknown members put into each object of it, but for those in a list of names. */
function withUnknown(v: JsonValue, stop: ReadonlySet<string>): JsonValue {
  if (Array.isArray(v)) return v.map((x) => withUnknown(x, stop));
  if (typeof v !== "object" || v === null) return v;
  return { ...Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stop.has(k) ? x : withUnknown(x, stop)])), ...UNKNOWN };
}
/** Plain values, and what is the conversation's or the app's. */
const STOP = new Set(["functionCall", "payload"]);

describe.each(RECORDS)("%s", (_name, record, natives, member) => {
  it("goes out byte for byte when it holds declared members only", () => {
    expect(blocks(run(natives(record)))).toContain(JSON.stringify(member === "renderUiWidgets" || member === "parts" ? [record] : record));
  });

  it("a member this version does not know goes out without a key, at every depth, and the declared ones stay", () => {
    const wire = blocks(run(natives(withUnknown(record, STOP) as Obj)));
    expect(wire).toContain("aFutureField");
    expect(wire).toContain(`${WORD} [removed]`);
    expect(wire).not.toContain("secret");
    // The key is left in declared members only, as often as they have it.
    const count = (text: string): number => text.split(KEY).length - 1;
    expect(count(wire)).toBe(count(blocks(run(natives(record)))));
    for (const value of Object.values(record)) if (typeof value !== "object") expect(wire).toContain(JSON.stringify(value));
  });
});

describe("a declared member that holds another type than declared", () => {
  /** A record with the given value in place of each plain one, at every depth. */
  const replaced = (value: unknown, by: unknown): unknown =>
    Array.isArray(value) ? value.map((v) => replaced(v, by)) : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaced(v, by)])) : by;

  it.each([
    ["nodeInfo", { path: "w.a", outputFor: ["w"], messageAsOutput: true }, (r: Obj) => [ev({ nodeInfo: r })]],
    ["citationMetadata", { citations: [{ uri: "https://a.example", publicationDate: { year: 2026 } }] }, (r: Obj) => [ev({ citationMetadata: r })]],
    ["videoMetadata", { fps: 1, startOffset: "1s" }, (r: Obj) => [part({ text: "a", videoMetadata: r })]],
    ["renderUiWidgets", { id: "w", provider: "mcp" }, (r: Obj) => [ev({ actions: { renderUiWidgets: [r] } })]],
  ] as [string, Obj, (r: Obj) => Obj[]][])("%s: an object, also in a list, is read as unknown", (_name, record, natives) => {
    for (const by of [{ ...UNKNOWN }, ["a", { ...UNKNOWN }]]) {
      const wire = JSON.stringify(run(natives(replaced(record, by) as Obj)));
      expect(wire).toContain(`${WORD} [removed]`);
      expect(wire).not.toContain(KEY);
    }
    // A plain value of another type, and a list of them, stay.
    for (const by of [TEXT, [TEXT, 1, null], 7]) expect(JSON.stringify(run(natives(replaced(record, by) as Obj)))).toContain(JSON.stringify(by));
  });

  it("one word: the word stays, an object in its place is read as unknown", () => {
    expect(blocks(run([part({ text: "a", mediaProcessing: "STATIC" })]))).toContain('"mediaProcessing":"STATIC"');
    const wire = blocks(run([part({ text: "a", mediaProcessing: { ...UNKNOWN } })]));
    expect(wire).toContain(`${WORD} [removed]`);
    expect(wire).not.toContain(KEY);
  });

  it("a widget's payload is data of the app and stays as it came", () => {
    const payload = { x: TEXT, ...UNKNOWN };
    expect(blocks(run([ev({ actions: { renderUiWidgets: [{ id: "w", provider: "mcp", payload }] } })]))).toContain(JSON.stringify(payload));
  });
});

describe("what is never changed", () => {
  it("Gemini's own tool calls and results, which it may need back, with a signature", () => {
    const parts: Obj[] = [
      { toolCall: { id: "t", toolType: "GOOGLE_SEARCH_WEB", args: { q: TEXT }, ...UNKNOWN }, thoughtSignature: `sk-${"a1B2".repeat(20)}` },
      { toolResponse: { id: "t", toolType: "GOOGLE_SEARCH_WEB", response: { found: TEXT, error: TEXT }, ...UNKNOWN }, thoughtSignature: `sk-${"a1B2".repeat(20)}` },
    ];
    for (const p of parts) expect(blocks(run([part(p)]))).toContain(JSON.stringify(p));
  });

  it("an app's own data", () => {
    const own = { x: TEXT, ...UNKNOWN };
    const wire = JSON.stringify(run([ev({ customMetadata: own, output: own }), ev({ actions: { agentState: own } }), part({ text: "a", partMetadata: own })]));
    expect(wire.split(JSON.stringify(own)).length - 1).toBe(4);
  });
});

describe("what is carried because it can't be mapped", () => {
  const odd: Obj = { aFutureField: `${WORD} ${KEY}`, deeper: { list: [`${WORD} ${KEY}`] } };
  const reply = (functionResponse: Obj): Obj => part({ functionResponse });
  const ask = (args: Obj): Obj => ev({ longRunningToolIds: ["k"], content: { role: "model", parts: [{ functionCall: { id: "k", name: "adk_request_confirmation", args } }] } });
  const report = { response_type: "ERROR_HANDLED_BY_REFLECT_AND_RETRY_PLUGIN", error_type: "E", error_details: "d", retry_count: 1, reflection_guidance: "g" };
  const live = (more: Obj): Obj[] => [
    { invocationId: "i", author: "a", modelVersion: "m", usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2, promptTokensDetails: [{ modality: "AUDIO", tokenCount: 1, ...more }] } },
    { invocationId: "i", author: "a", modelVersion: "m", turnComplete: true },
  ];
  const cases: [string, (more: Obj) => Obj[]][] = [
    ["a call without a name", (more) => [part({ functionCall: { id: "c", args: { x: TEXT }, ...more } })]],
    ["an image without its data", (more) => [part({ inlineData: { mimeType: "image/png", ...more } })]],
    ["a file without its address", (more) => [part({ fileData: { mimeType: "a/b", ...more } })]],
    ["code without its text", (more) => [part({ executableCode: { language: "PYTHON", ...more } })]],
    ["a result that matches no call", (more) => [reply({ name: "f", response: { x: TEXT }, ...more })]],
    ["a second result", (more) => [call, reply({ id: "c", name: "f", response: {} }), reply({ id: "c", name: "f", response: { x: TEXT }, ...more })]],
    ["the tokens of a Live session", live],
    ["ADK's question for a yes", (more) => [ask({ originalFunctionCall: { id: "c", name: "f", args: { x: TEXT }, ...more }, toolConfirmation: { hint: "?", confirmed: false, payload: { x: TEXT }, ...more }, ...more })]],
    ["the report of ADK's retry plugin", (more) => [call, reply({ id: "c", name: "f", response: { ...report, ...more } })]],
    ...["branch", "isolationScope", "interactionId", "modelVersion", "candidateIndex", "isScratchpad", "startTime", "endTime"].map((name): [string, (more: Obj) => Obj[]] => [`an object as ${name}`, (more) => [ev({ [name]: more })]]),
    ...["endOfAgent", "rewindBeforeInvocationId"].map((name): [string, (more: Obj) => Obj[]] => [`an object as ${name}`, (more) => [ev({ actions: { [name]: more } })]]),
    ["an object as a file's version", (more) => [ev({ actions: { artifactDelta: { "a.txt": more } } })]],
  ];

  it.each(cases)("%s: a member that this version does not know goes out without a key", (_name, natives) => {
    const wire = JSON.stringify(run(natives(odd)));
    expect(wire).toContain(`${WORD} [removed]`);
    // The key is left only where the model or a tool wrote it.
    expect(wire.split(KEY).length).toBe(JSON.stringify(run(natives({}))).split(KEY).length);
  });

  it("known members and an app's data in it stay byte for byte", () => {
    const text = (natives: Obj[]): string => JSON.stringify(run(natives));
    for (const [name, natives] of cases.slice(0, 9)) expect(text(natives({})), name).not.toContain("[removed]");
    expect(text([ev({ branch: "a.b", interactionId: "x", route: ["l", 1, true], isolationScope: "s", actions: { artifactDelta: { "a.txt": 2 }, endOfAgent: true } })])).toContain(JSON.stringify({ "a.txt": 2 }));
  });
});
